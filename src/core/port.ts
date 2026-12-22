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
}

export interface Endpoint {
  open(): Promise<void>;
  close(): Promise<void>;
  execute(op: Operation, signal: AbortSignal): Promise<OperationResult>;
}

export interface ProtocolAdapter {
  manifest: AdapterManifest;
  createClient(config: Config, ctx: EndpointContext): Endpoint;
  createSimulator?(config: Config, ctx: EndpointContext): Endpoint;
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
