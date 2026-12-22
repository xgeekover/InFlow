import { randomUUID } from 'node:crypto';
import mqtt, { type IPublishPacket, type MqttClient } from 'mqtt';
import type {
  BatchResult,
  Config,
  Endpoint,
  EndpointContext,
  Operation,
  OperationResult,
  ProtocolAdapter,
} from '../../core/port.ts';
import { listOf, tlsOptions } from '../fields.ts';
import { mqttManifest } from './manifest.ts';

type Qos = 0 | 1 | 2;

/** The peer and the simulated system are both clients of the same broker. */
class MqttEndpoint implements Endpoint {
  private readonly config: Config;
  private readonly ctx: EndpointContext;
  private client: MqttClient | null = null;

  constructor(config: Config, ctx: EndpointContext) {
    this.config = config;
    this.ctx = ctx;
  }
  async open() {
    const { config } = this;
    const client = mqtt.connect(String(config.url), {
      protocolVersion: config.version === '3.1.1' ? 4 : 5,
      clientId: config.clientId ? String(config.clientId) : `flowcraft-${randomUUID().slice(0, 8)}`,
      ...(config.username ? { username: String(config.username) } : {}),
      ...(config.password ? { password: String(config.password) } : {}),
      connectTimeout: Number(config.connectTimeoutMs ?? 5000),
      // The runtime reconnects, so that every protocol reports a lost connection the same way.
      reconnectPeriod: 0,
      clean: true,
      ...tlsOptions(config),
    });
    try {
      await new Promise<void>((resolve, reject) => {
        client.once('connect', () => resolve());
        client.once('error', reject);
        client.once('close', () => reject(new Error('The broker closed the connection')));
      });
      client.on('error', () => {});
      const receive = (topic: string, body: Buffer, packet: IPublishPacket) => {
        const props = packet.properties?.userProperties ?? {};
        const headers = Object.fromEntries(
          Object.entries(props).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v)]),
        );
        return this.ctx.receive({ operation: 'message', address: topic, headers, payload: body });
      };
      if (this.ctx.oneAtATime)
        // The broker gets its acknowledgement, and sends more, only when the message was taken care of.
        client.handleMessage = (packet, done) => {
          const m = packet as IPublishPacket;
          receive(m.topic, m.payload as Buffer, m).then(
            () => done(),
            (e: Error) => done(e),
          );
        };
      else client.on('message', (topic, body, packet) => void receive(topic, body, packet));
      const topics = listOf(config.subscribe);
      if (topics.length > 0) {
        const granted = await client.subscribeAsync(topics, { qos: Number(config.qos ?? 1) as Qos });
        const refused = granted.filter((g) => g.qos >= 128).map((g) => g.topic);
        if (refused.length > 0) throw new Error(`The broker refused the subscription: ${refused.join(', ')}`);
      }
    } catch (e) {
      client.end(true);
      throw e;
    }
    client.on('close', () => {
      if (this.client === client) this.ctx.lost('The broker connection was closed');
    });
    this.client = client;
  }
  async close() {
    const client = this.client;
    this.client = null;
    await client?.endAsync(true);
  }
  executeBatch(ops: Operation[]): Promise<BatchResult> {
    return Promise.all(ops.map((op) => this.execute(op).catch((e: Error) => e)));
  }
  async execute(op: Operation): Promise<OperationResult> {
    if (!op.address) throw new Error('Topic is empty');
    await this.client!.publishAsync(op.address, op.payload as Buffer, {
      qos: Number(op.params.qos ?? 1) as Qos,
      retain: op.params.retain === true,
      ...(this.config.version === '3.1.1' || Object.keys(op.headers).length === 0
        ? {}
        : { properties: { userProperties: op.headers } }),
    });
    return { status: 'published', headers: {} };
  }
}

export const mqttAdapter: ProtocolAdapter = {
  manifest: mqttManifest,
  createClient: (config, ctx) => new MqttEndpoint(config, ctx),
  createSimulator: (config, ctx) => new MqttEndpoint(config, ctx),
};
