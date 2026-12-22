import { randomUUID } from 'node:crypto';
import { Admin, type BaseOptions, Consumer, type MessagesStream, Producer } from '@platformatic/kafka';
import type {
  Config,
  Endpoint,
  EndpointContext,
  Operation,
  OperationResult,
  ProtocolAdapter,
} from '../../core/port.ts';
import { listOf, tlsOptions } from '../fields.ts';
import { kafkaManifest } from './manifest.ts';

const text = (b: Buffer | undefined | null) => (b ? b.toString('utf8') : '');

/** The library wraps the useful reason in several layers. */
function reasonOf(e: unknown): Error {
  const seen: string[] = [];
  const visit = (x: unknown) => {
    const error = x as { message?: string; errors?: unknown[]; cause?: unknown } | undefined;
    if (!error) return;
    if (error.message && !seen.includes(error.message)) seen.push(error.message);
    for (const inner of error.errors ?? []) visit(inner);
    visit(error.cause);
  };
  visit(e);
  return new Error(seen.join(' ← ') || String(e));
}

/** The peer and the simulated system are both ordinary clients of the same cluster. */
class KafkaEndpoint implements Endpoint {
  private readonly config: Config;
  private readonly ctx: EndpointContext;
  private producer: Producer<Buffer, Buffer, Buffer, Buffer> | null = null;
  private consumer: Consumer<Buffer, Buffer, Buffer, Buffer> | null = null;
  private stream: MessagesStream<Buffer, Buffer, Buffer, Buffer> | null = null;
  private closing = false;

  constructor(config: Config, ctx: EndpointContext) {
    this.config = config;
    this.ctx = ctx;
  }

  async open() {
    const { config } = this;
    const options: BaseOptions = {
      clientId: `workbench-${randomUUID().slice(0, 8)}`,
      bootstrapBrokers: listOf(config.brokers),
      connectTimeout: Number(config.connectTimeoutMs ?? 5000),
      retries: 2,
      retryDelay: 300,
      ...(config.tls ? { tls: tlsOptions(config) } : {}),
      ...(config.sasl && config.sasl !== 'none'
        ? {
            sasl: {
              mechanism: config.sasl as 'PLAIN',
              username: String(config.username ?? ''),
              password: String(config.password ?? ''),
            },
          }
        : {}),
    };
    const topics = listOf(config.subscribe);
    try {
      await this.prepareTopics(options, topics);
      this.producer = new Producer({
        ...options,
        acks: config.acks === '0' ? 0 : config.acks === '1' ? 1 : -1,
        ...(config.compression && config.compression !== 'none' ? { compression: config.compression as 'gzip' } : {}),
        autocreateTopics: config.createTopics === true,
      });
      if (topics.length > 0) await this.subscribe(options, topics);
    } catch (e) {
      throw reasonOf(e);
    }
  }

  private async prepareTopics(options: BaseOptions, topics: string[]) {
    const admin = new Admin(options);
    try {
      const known = new Set(await admin.listTopics());
      const missing = topics.filter((t) => !known.has(t));
      if (missing.length === 0) return;
      if (this.config.createTopics !== true) throw new Error(`Topic does not exist: ${missing.join(', ')}`);
      await admin
        .createTopics({ topics: missing, partitions: Number(this.config.partitions ?? 3), replicas: -1 })
        .catch((e) => {
          // The other end of the same channel may have created it a moment ago.
          if (!/already exists/i.test(reasonOf(e).message)) throw e;
        });
    } finally {
      await admin.close();
    }
  }

  private async subscribe(options: BaseOptions, topics: string[]) {
    const consumer = new Consumer({
      ...options,
      groupId: this.config.groupId ? String(this.config.groupId) : `workbench-${randomUUID()}`,
    });
    this.consumer = consumer;
    const stream = await consumer.consume({ topics, mode: 'latest', autocommit: true, maxWaitTime: 100, minBytes: 1 });
    this.stream = stream;
    // Messages sent before the starting offsets are known would be missed, so open() waits for them.
    if (stream.offsetsToFetch.size === 0)
      await new Promise<void>((resolve, reject) => {
        stream.once('offsets', () => resolve());
        stream.once('error', reject);
      });
    stream.on('data', (m) => {
      void this.ctx.receive({
        operation: 'message',
        address: m.topic,
        headers: Object.fromEntries([...m.headers].map(([k, v]) => [text(k), text(v)])),
        payload: m.value ?? Buffer.alloc(0),
      });
    });
    stream.on('error', (e: Error) => {
      if (!this.closing) this.ctx.lost(reasonOf(e).message);
    });
  }

  async close() {
    this.closing = true;
    const { stream, consumer, producer } = this;
    this.stream = null;
    this.consumer = null;
    this.producer = null;
    // Each step runs even when an earlier one fails, which is normal when the broker is gone.
    await stream?.close().catch(() => {});
    await consumer?.close(true).catch(() => {});
    await producer?.close(true).catch(() => {});
  }

  async execute(op: Operation): Promise<OperationResult> {
    if (!op.address) throw new Error('Topic is empty');
    const { key, partition } = op.params;
    try {
      const result = await this.producer!.send({
        messages: [
          {
            topic: op.address,
            value: op.payload as Buffer,
            ...(key === undefined || key === null || key === '' ? {} : { key: Buffer.from(String(key)) }),
            ...(partition === undefined || partition === null || partition === ''
              ? {}
              : { partition: Number(partition) }),
            headers: new Map(Object.entries(op.headers).map(([k, v]) => [Buffer.from(k), Buffer.from(v)])),
          },
        ],
      });
      const at = result.offsets?.[0];
      return { status: 'acked', headers: at ? { partition: String(at.partition), offset: String(at.offset) } : {} };
    } catch (e) {
      throw reasonOf(e);
    }
  }
}

export const kafkaAdapter: ProtocolAdapter = {
  manifest: kafkaManifest,
  createClient: (config, ctx) => new KafkaEndpoint(config, ctx),
  createSimulator: (config, ctx) => new KafkaEndpoint(config, ctx),
};
