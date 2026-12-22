import { randomUUID } from 'node:crypto';
import { Admin, type BaseOptions, Consumer, type Message, type MessagesStream, Producer } from '@platformatic/kafka';
import type {
  BatchResult,
  Config,
  Endpoint,
  EndpointContext,
  LogOptions,
  LogRecord,
  LogSource,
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

function clientOptions(config: Config): BaseOptions {
  return {
    clientId: `flowcraft-${randomUUID().slice(0, 8)}`,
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
}

async function prepareTopics(options: BaseOptions, config: Config, topics: string[]) {
  const admin = new Admin(options);
  try {
    const known = new Set(await admin.listTopics());
    const missing = topics.filter((t) => !known.has(t));
    if (missing.length === 0) return;
    if (config.createTopics !== true) throw new Error(`Topic does not exist: ${missing.join(', ')}`);
    await admin
      .createTopics({ topics: missing, partitions: Number(config.partitions ?? 3), replicas: -1 })
      .catch((e) => {
        // The other end of the same channel may have created it a moment ago.
        if (!/already exists/i.test(reasonOf(e).message)) throw e;
      });
  } finally {
    await admin.close();
  }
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
    const options = clientOptions(config);
    const topics = listOf(config.subscribe);
    try {
      await prepareTopics(options, config, topics);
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

  private async subscribe(options: BaseOptions, topics: string[]) {
    const consumer = new Consumer({
      ...options,
      groupId: this.config.groupId ? String(this.config.groupId) : `flowcraft-${randomUUID()}`,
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
    try {
      const result = await this.producer!.send({ messages: [messageOf(op)] });
      const at = result.offsets?.[0];
      return { status: 'acked', headers: at ? { partition: String(at.partition), offset: String(at.offset) } : {} };
    } catch (e) {
      throw reasonOf(e);
    }
  }
  async executeBatch(ops: Operation[]): Promise<BatchResult> {
    if (ops.some((op) => !op.address)) throw new Error('Topic is empty');
    try {
      await this.producer!.send({ messages: ops.map(messageOf) });
      return ops.map(() => ({ status: 'acked', headers: {} }));
    } catch (e) {
      throw reasonOf(e);
    }
  }
}

function messageOf(op: Operation) {
  const { key, partition } = op.params;
  const set = (v: unknown) => v !== undefined && v !== null && v !== '';
  return {
    topic: op.address,
    value: op.payload as Buffer,
    ...(set(key) ? { key: Buffer.from(String(key)) } : {}),
    ...(set(partition) ? { partition: Number(partition) } : {}),
    headers: new Map(Object.entries(op.headers).map(([k, v]) => [Buffer.from(k), Buffer.from(v)])),
  };
}

const positionOf = (partition: string) => {
  const cut = partition.lastIndexOf('/');
  return { topic: partition.slice(0, cut), partition: Number(partition.slice(cut + 1)) };
};

/** A consumer group read by hand: what is fetched waits for `read`, and only `commit` moves the group on. */
class KafkaLog implements LogSource {
  private readonly config: Config;
  private readonly options: LogOptions;
  private readonly lost: (reason: string) => void;
  private consumer: Consumer<Buffer, Buffer, Buffer, Buffer> | null = null;
  private stream: MessagesStream<Buffer, Buffer, Buffer, Buffer> | null = null;
  private wake = () => {};
  private closing = false;

  constructor(config: Config, options: LogOptions, lost: (reason: string) => void) {
    this.config = config;
    this.options = options;
    this.lost = lost;
  }

  async open() {
    const { config } = this;
    const { topics, groupId, from, sinceTs, buffer, instanceId } = this.options;
    if (topics.length === 0) throw new Error('Topic is empty');
    const options = clientOptions(config);
    try {
      await prepareTopics(options, config, topics);
      if (sinceTs !== null) await this.rewind(options, sinceTs);
      const consumer = new Consumer({ ...options, groupId, groupInstanceId: instanceId, sessionTimeout: 30_000 });
      this.consumer = consumer;
      const stream = await consumer.consume({
        topics,
        mode: 'committed',
        fallbackMode: from,
        autocommit: false,
        // Partitions that stay here go on where they are when another reader joins.
        keepPositionsOnRebalance: true,
        maxWaitTime: 100,
        minBytes: 1,
        highWaterMark: buffer,
      });
      this.stream = stream;
      stream.on('error', (e: Error) => {
        if (!this.closing) this.lost(reasonOf(e).message);
      });
      stream.on('close', () => {
        this.wake();
        if (!this.closing) this.lost('The consumer was closed');
      });
      // Without positions of its own a group begins at the end, which has to be known before events are sent.
      if (stream.offsetsToFetch.size === 0)
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10_000);
          stream.once('offsets', () => {
            clearTimeout(timer);
            resolve();
          });
          stream.once('error', reject);
        });
      await this.keepStart();
    } catch (e) {
      await this.close();
      throw reasonOf(e);
    }
  }

  /**
   * Saves where reading begins. Until something is finished the group would have no position, and a
   * reader that comes back would begin at the end once more and skip what was sent meanwhile.
   */
  private async keepStart() {
    for (let left = 10; ; left--) {
      const offsets = [...this.stream!.offsetsToFetch]
        .map(([key, offset]) => {
          const at = key.lastIndexOf(':');
          return { topic: key.slice(0, at), partition: Number(key.slice(at + 1)), offset, leaderEpoch: -1 };
        })
        .filter((o) => this.mine(o.topic, o.partition));
      if (offsets.length === 0) return;
      try {
        await this.consumer!.commit({ offsets });
        return;
      } catch (e) {
        // Another reader joins at the same moment, which changes who has which partition.
        if (left === 0) throw e;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }

  /** Moves the group back. Works only while nobody reads with it. */
  private async rewind(options: BaseOptions, sinceTs: number) {
    const { topics, groupId } = this.options;
    const consumer = new Consumer({ ...options, groupId: `flowcraft-${randomUUID()}` });
    const admin = new Admin(options);
    try {
      const [ends, wanted] = await Promise.all([
        consumer.listOffsets({ topics }),
        consumer.listOffsets({ topics, timestamp: BigInt(Math.trunc(sinceTs)) }),
      ]);
      await admin.alterConsumerGroupOffsets({
        groupId,
        topics: topics.map((name) => ({
          name,
          partitionOffsets: (ends.get(name) ?? []).map((end, partition) => {
            const at = wanted.get(name)?.[partition] ?? -1n;
            // -1: nothing in this partition is that new.
            return { partition, offset: at < 0n ? end : at };
          }),
        })),
      });
    } finally {
      await consumer.close(true).catch(() => {});
      await admin.close();
    }
  }

  async read(max: number, waitMs: number): Promise<LogRecord[]> {
    const { stream } = this;
    if (!stream) throw new Error('The source is not open');
    const out: LogRecord[] = [];
    // Fetching begins with this listener, and stops for good without it.
    if (stream.listenerCount('readable') === 0) stream.on('readable', () => this.wake());
    const take = () => {
      while (out.length < max) {
        const m = stream.read() as Message<Buffer, Buffer, Buffer, Buffer> | null;
        if (m === null) return;
        // Read ahead, but another reader has this partition by now and will read it again.
        if (!this.mine(m.topic, m.partition)) continue;
        out.push({
          operation: 'message',
          address: m.topic,
          headers: Object.fromEntries([...m.headers].map(([k, v]) => [text(k), text(v)])),
          payload: m.value ?? Buffer.alloc(0),
          key: text(m.key),
          partition: `${m.topic}/${m.partition}`,
          position: String(m.offset),
          ts: Number(m.timestamp),
        });
      }
    };
    take();
    if (out.length > 0 || stream.destroyed) return out;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wake = () => {};
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      this.wake = done;
    });
    take();
    return out;
  }

  private mine(topic: string, partition: number): boolean {
    const assigned = this.consumer?.assignments;
    return !assigned || assigned.some((a) => a.topic === topic && a.partitions.includes(partition));
  }

  async commit(positions: Record<string, string>) {
    const offsets = Object.entries(positions).map(([p, position]) => ({
      ...positionOf(p),
      offset: BigInt(position) + 1n,
      leaderEpoch: -1,
    }));
    if (offsets.length === 0) return;
    try {
      await this.consumer!.commit({ offsets });
    } catch (e) {
      throw reasonOf(e);
    }
  }

  async lag(): Promise<Record<string, number>> {
    const lags = await this.consumer!.getLag({ topics: this.options.topics });
    const out: Record<string, number> = {};
    // -1 marks a partition that another reader of the group has.
    for (const [topic, values] of lags)
      values.forEach((lag, partition) => {
        if (lag >= 0n) out[`${topic}/${partition}`] = Number(lag);
      });
    return out;
  }

  async close() {
    this.closing = true;
    const { stream, consumer } = this;
    this.stream = null;
    this.consumer = null;
    await stream?.close().catch(() => {});
    try {
      // With a fixed name the group would keep its place until the session is over.
      await consumer?.leaveGroup(true);
    } catch {
      // The group finds out by itself.
    }
    await consumer?.close(true).catch(() => {});
  }
}

export const kafkaAdapter: ProtocolAdapter = {
  manifest: kafkaManifest,
  createClient: (config, ctx) => new KafkaEndpoint(config, ctx),
  createSimulator: (config, ctx) => new KafkaEndpoint(config, ctx),
  createLog: (config, options, ctx) => new KafkaLog(config, options, ctx.lost),
};
