import { createHash, randomUUID } from 'node:crypto';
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
import { Inflow } from '../inbox.ts';
import { mqttManifest } from './manifest.ts';

type Qos = 0 | 1 | 2;
/** For how long a broker keeps messages for a stream that is not running. */
const SESSION_SECONDS = 7 * 24 * 3600;

/**
 * The broker also keeps the subscriptions of a session, so other topics need another name. Short,
 * because MQTT 3.1.1 promises no more than 23 characters.
 */
const nameOf = (session: string | undefined, topics: string[]) =>
  session === undefined
    ? `flowcraft-${randomUUID().slice(0, 8)}`
    : `flow-${createHash('sha256')
        .update(JSON.stringify([session, topics]))
        .digest('hex')
        .slice(0, 18)}`;

/** Whether a topic belongs to one of the filters, which may have wildcards or say how it is shared. */
function matcherOf(filters: string[]): (topic: string) => boolean {
  const rules = filters.map((f) => f.replace(/^\$(share\/[^/]+|queue|exclusive)\//, '').split('/'));
  return (topic) => {
    const parts = topic.split('/');
    return rules.some((rule) => {
      const rest = rule.at(-1) === '#';
      const fixed = rest ? rule.slice(0, -1) : rule;
      if (rest ? parts.length < fixed.length : parts.length !== fixed.length) return false;
      return fixed.every((r, i) => r === '+' || r === parts[i]);
    });
  };
}

/** The peer and the simulated system are both clients of the same broker. */
class MqttEndpoint implements Endpoint {
  private readonly config: Config;
  private readonly ctx: EndpointContext;
  private readonly inflow = new Inflow();
  private client: MqttClient | null = null;

  constructor(config: Config, ctx: EndpointContext) {
    this.config = config;
    this.ctx = ctx;
  }
  async open() {
    const { config, ctx } = this;
    const version = config.version === '3.1.1' ? 4 : 5;
    const topics = listOf(config.subscribe);
    const client = mqtt.connect(String(config.url), {
      protocolVersion: version,
      clientId: String(config.clientId || nameOf(ctx.session, topics)),
      ...(config.username ? { username: String(config.username) } : {}),
      ...(config.password ? { password: String(config.password) } : {}),
      connectTimeout: Number(config.connectTimeoutMs ?? 5000),
      // The runtime reconnects, so that every protocol reports a lost connection the same way.
      reconnectPeriod: 0,
      // With a session the broker keeps what arrives while this client is away.
      clean: ctx.session === undefined,
      ...(ctx.session !== undefined && version === 5 ? { properties: { sessionExpiryInterval: SESSION_SECONDS } } : {}),
      ...tlsOptions(config),
    });
    const receive = (topic: string, body: Buffer, packet: IPublishPacket) => {
      const props = packet.properties?.userProperties ?? {};
      const headers = Object.fromEntries(
        Object.entries(props).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v)]),
      );
      return ctx.receive({ operation: 'message', address: topic, headers, payload: body });
    };
    // Before the connection is there: a broker with a session sends what it kept at once.
    if (ctx.paced) {
      // A session under a name that the user chose may still have topics that were taken out since.
      const matches = config.clientId ? matcherOf(topics) : () => true;
      // The library goes on when it is told to, so not telling it is what pauses it.
      let paused = false;
      let goOn: (() => void) | null = null;
      const line = this.inflow.join({
        pause: () => {
          paused = true;
        },
        resume: () => {
          paused = false;
          goOn?.();
          goOn = null;
        },
      });
      client.on('close', () => line.leave());
      const acknowledge = (client as unknown as { _sendPacket(p: object): void })._sendPacket.bind(client);
      client.handleMessage = (packet, next) => {
        const m = packet as IPublishPacket;
        // The library acknowledges before it goes on, one message at a time. Many are saved together
        // here, so it goes on at once, and each acknowledgement follows when its message is safe. One
        // that could not be kept gets none, so it comes again with the next connection.
        const later = m.qos === 1;
        const body = m.payload as Buffer;
        line.push(body.byteLength, async () => {
          if (matches(m.topic)) await receive(m.topic, body, m);
          if (later && client.connected) acknowledge({ cmd: 'puback', messageId: m.messageId, reasonCode: 0 });
        });
        const go = () => next(later ? new Error('acknowledged later') : undefined);
        if (paused) goOn = go;
        else go();
      };
    } else client.on('message', (topic, body, packet) => void receive(topic, body, packet));
    try {
      await new Promise<void>((resolve, reject) => {
        client.once('connect', () => resolve());
        client.once('error', reject);
        client.once('close', () => reject(new Error('The broker closed the connection')));
      });
      client.on('error', () => {});
      if (topics.length > 0) {
        // With QoS 2 the library confirms a message before anybody has it, and a broker does not send
        // it again after that. With 1 it does, until the message is safe.
        const qos = Math.min(Number(config.qos ?? 1), ctx.paced ? 1 : 2) as Qos;
        const granted = await client.subscribeAsync(topics, { qos });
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
    await this.inflow.drained();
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
