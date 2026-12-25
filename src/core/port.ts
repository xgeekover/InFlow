import type { Binding, Channel, ConfigRecord } from '../shared/model.ts';

/** The contract every protocol implements. The engine knows nothing beyond this file. */

export interface FieldDef {
  key: string;
  label: { ko: string; en: string };
  type: 'string' | 'text' | 'number' | 'boolean' | 'select' | 'secret';
  required?: boolean;
  default?: string | number | boolean;
  options?: string[];
  placeholder?: string;
  min?: number;
  max?: number;
}

export interface OperationDef {
  name: string;
  label: { ko: string; en: string };
  /** Who can perform it: the peer that talks to the system, or the simulated system itself. */
  actors: ('peer' | 'system')[];
  params: FieldDef[];
  addressLabel?: { ko: string; en: string };
  addressPlaceholder?: string;
  hasPayload: boolean;
}

export interface SourceDef {
  /**
   * `log`: the other side keeps the events and hands them out again from any position.
   * `push`: events arrive once, so the stream writes them down before it goes on.
   * `poll`: the stream asks again and again for what is new.
   */
  kind: 'log' | 'push' | 'poll';
  /** Several readers can share the events. */
  partitions: boolean;
  /** The stream can open the server that a sender connects to. */
  listens: boolean;
  /** The stream can connect to the sender. */
  connects: boolean;
  /** A sender waits when it is not read. Otherwise something is lost when everything is full. */
  waits: boolean;
  /**
   * The connection is not read while many events are unfinished, so none of them ever has to be
   * turned away. Without it a sender that waits for an answer is told when there is no room.
   */
  paces?: boolean;
  /** The setting that says what to receive, which a source step can replace. */
  addressKey?: string;
  /** `poll`: the query takes the cursor by name instead of by position. */
  named?: boolean;
}

export interface AdapterManifest {
  protocol: string;
  label: string;
  /** `server`: the simulator listens. `client`: it joins a shared medium. `none`: no simulator. */
  simulator: 'server' | 'client' | 'none';
  /** A real system's incoming messages can be watched because the medium is shared. */
  sharedMedium: boolean;
  /** Messages carry headers, so the correlation ID can travel outside the payload. */
  headers: boolean;
  /** Settings with which this protocol has no headers after all. */
  headersExcept?: { key: string; value: string };
  /** `native` payloads (rows, OPC UA values) skip the byte codec. */
  payload: 'bytes' | 'native';
  /** `return`: a rule's reply is the return value of the request. `send`: it is a new message. */
  reply: 'return' | 'send';
  /** Operation used when a rule replies or a generator publishes. */
  systemOperation: string;
  /** How a stream can read from this protocol. Missing when it cannot. */
  source?: SourceDef;
  clientFields: FieldDef[];
  simulatorFields: FieldDef[];
  operations: OperationDef[];
}

export type Config = Record<string, string | number | boolean | null>;

export interface Operation {
  operation: string;
  address: string;
  params: Config;
  headers: Record<string, string>;
  payload: unknown;
  /** Opaque value from an inbound message, e.g. which connection to answer on. */
  replyTo?: unknown;
}

export interface OperationResult {
  status: string;
  headers: Record<string, string>;
  /** undefined when the protocol has no answer to give. */
  payload?: unknown;
  /** The other side answered, but with a failure (HTTP 500, a bad OPC UA status). */
  failed?: boolean;
}

export interface Inbound {
  operation: string;
  address: string;
  headers: Record<string, string>;
  payload: unknown;
  status?: string;
  replyTo?: unknown;
}

export interface EndpointContext {
  /**
   * Hands over an inbound message. With `reply: 'return'` it resolves to the rule's reply:
   * an empty status means no rule matched, and undefined means the message was lost on purpose.
   */
  receive(message: Inbound): Promise<OperationResult | undefined>;
  /** The connection was lost without `close()` being called. */
  lost(reason: string): void;
  /** Directory the adapter may keep files in, such as OPC UA certificates. */
  dataDir: string;
  /**
   * Stop reading from the connection while many calls of `receive` have not resolved. Set by
   * streams, where that is what slows down the sender.
   */
  paced?: boolean;
  /**
   * A name that stays the same over restarts. Where the other side can keep messages for a client
   * that is away, it should do so under this name. Set by streams.
   */
  session?: string;
}

/** One result per operation, in order. An Error says that this one operation failed. */
export type BatchResult = (OperationResult | Error)[];

export interface Endpoint {
  open(): Promise<void>;
  /**
   * Asks the other side for a sign of life, where `open` does not talk to it. Called after `open`
   * and only when the user tests the connection. Must not change anything over there.
   */
  probe?(): Promise<void>;
  close(): Promise<void>;
  execute(op: Operation, signal: AbortSignal): Promise<OperationResult>;
  /** Many operations in one go. Throws when the connection is the problem and not one of them. */
  executeBatch?(ops: Operation[], signal: AbortSignal): Promise<BatchResult>;
}

export interface LogRecord extends Inbound {
  key: string;
  partition: string;
  /** Position within the partition. The next one is always higher. */
  position: string;
  /** Epoch milliseconds given by the source. */
  ts: number;
}
export interface LogOptions {
  topics: string[];
  groupId: string;
  from: 'latest' | 'earliest';
  /** Forget the saved position and begin at the first event at or after this moment. */
  sinceTs: number | null;
  /** Records the source may keep in memory before they are read. */
  buffer: number;
  /** Always the same for this reader, so that after a crash it gets its share back at once. */
  instanceId: string;
}
/** Events that the other side keeps. Reading is what moves them, so not reading slows it down. */
export interface LogSource {
  open(): Promise<void>;
  /** Up to `max` records: at once when there are any, or an empty list after `waitMs`. */
  read(max: number, waitMs: number): Promise<LogRecord[]>;
  /** Everything up to and including these positions is done. */
  commit(positions: Record<string, string>): Promise<void>;
  /** Events that are waiting on the other side, by partition. */
  lag(): Promise<Record<string, number>>;
  close(): Promise<void>;
}

export interface ProtocolAdapter {
  manifest: AdapterManifest;
  createClient(config: Config, ctx: EndpointContext): Endpoint;
  createSimulator?(config: Config, ctx: EndpointContext): Endpoint;
  /** Needed when `manifest.source.kind` is `log`. */
  createLog?(config: Config, options: LogOptions, ctx: Pick<EndpointContext, 'lost'>): LogSource;
}

/** Whether a message on this connection can carry headers. */
export function carriesHeaders(manifest: AdapterManifest, config: ConfigRecord | Config | null): boolean {
  const except = manifest.headersExcept;
  return manifest.headers && !(except && config?.[except.key] === except.value);
}

/** Whether messages of a channel arrive with a correlation ID. Without one, a wait cannot filter by it. */
export function correlates(manifest: AdapterManifest, channel: Channel, binding: Binding): boolean {
  const { source } = channel.correlation;
  const config = binding === 'real' ? channel.realConfig : channel.virtualConfig;
  return source === 'payload' || (source === 'header' && carriesHeaders(manifest, config));
}

/** Checks a configuration against field definitions and fills in defaults. */
export function normalizeConfig(
  fields: FieldDef[],
  config: ConfigRecord | Config,
): { config: Config; problems: string[] } {
  const problems: string[] = [];
  const out: Config = {};
  for (const f of fields) {
    let value = config[f.key] as Config[string] | { $secret: string } | undefined;
    if (value === undefined || value === null || value === '') value = f.default ?? null;
    if (value === null) {
      if (f.required) problems.push(`${f.label.en} is required`);
      out[f.key] = null;
      continue;
    }
    if (typeof value === 'object') {
      // Still a secret reference: the caller resolves it before connecting.
      out[f.key] = null;
      continue;
    }
    if (f.type === 'number') {
      const n = Number(value);
      if (Number.isNaN(n)) problems.push(`${f.label.en} must be a number`);
      else if (f.min !== undefined && n < f.min) problems.push(`${f.label.en} must be at least ${f.min}`);
      else if (f.max !== undefined && n > f.max) problems.push(`${f.label.en} must be at most ${f.max}`);
      out[f.key] = n;
    } else if (f.type === 'boolean') out[f.key] = value === true || value === 'true';
    else {
      if (f.type === 'select' && f.options && !f.options.includes(String(value)))
        problems.push(`${f.label.en} must be one of ${f.options.join(', ')}`);
      out[f.key] = String(value);
    }
  }
  return { config: out, problems };
}
