import type { MessageCodec } from '../core/codec.ts';
import { createCodec } from '../core/codec.ts';
import { evaluateGroup } from '../core/condition.ts';
import { COPY, corruptPayload, type FaultDecision, FaultPipeline } from '../core/fault.ts';
import { globMatch } from '../core/glob.ts';
import { applyMapping } from '../core/mapping.ts';
import { getPath, setPath } from '../core/path.ts';
import {
  type Config,
  carriesHeaders,
  type Endpoint,
  type Inbound,
  type Operation,
  type OperationResult,
  type ProtocolAdapter,
} from '../core/port.ts';
import { renderPayload, renderRecord, renderText, type Scope, toText } from '../core/template.ts';
import type { Channel, FaultSpec, Mapping, MessageSchema, RuleAction, Side, TraceMessage } from '../shared/model.ts';
import { untilAborted } from './abort.ts';
import { LOST } from './journal.ts';
import { Masker } from './masking.ts';
import {
  type EndpointEvents,
  type EndpointHandle,
  type EndpointState,
  type ExecuteRequest,
  type ExecuteResult,
  NO_RUN,
} from './types.ts';

export interface EndpointSpec {
  channel: Channel;
  side: Side;
  /** Fully resolved: templates rendered and secrets in place. */
  config: Config;
  secrets: string[];
  schemas: MessageSchema[];
  mappings: Mapping[];
  variables: Record<string, string>;
  dataDir: string;
}

const now = () => performance.timeOrigin + performance.now();
const EMPTY = new Uint8Array();
const RECONNECT_MIN = 200;
const RECONNECT_MAX = 5000;
/** A driver that never finishes connecting is given up after its own time limit and this much more. */
const OPEN_GRACE = 25_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', aborted);
      resolve();
    }
    function aborted() {
      clearTimeout(timer);
      reject(signal!.reason);
    }
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

const NO_ACTION: RuleAction = {
  type: 'send',
  operation: '',
  address: '',
  payload: '',
  status: '',
  headers: {},
  mappingId: null,
  delayMs: 0,
  stateKey: '',
};

function sizeOf(payload: unknown): number {
  if (payload === undefined || payload === null) return 0;
  return Buffer.byteLength(typeof payload === 'string' ? payload : (JSON.stringify(payload) ?? ''));
}

/**
 * Everything around a protocol that is the same for all of them: encoding, correlation, faults,
 * simulator rules, generators, tracing and reconnecting. The adapter only moves messages.
 */
export class EndpointRuntime implements EndpointHandle {
  readonly side: Side;
  private readonly spec: EndpointSpec;
  private readonly adapter: ProtocolAdapter;
  private readonly events: EndpointEvents;
  private readonly codec: MessageCodec | null;
  private readonly masker: Masker;
  private readonly faults = new FaultPipeline();
  private readonly state: Record<string, unknown>;
  private endpoint: Endpoint | null = null;
  private status: EndpointState = 'closed';
  private wanted = false;
  private timers = new Set<NodeJS.Timeout>();
  private reconnecting: Promise<void> | null = null;
  /** Ends the down time of an injected disconnect early. */
  private downtime: AbortController | null = null;

  constructor(spec: EndpointSpec, adapter: ProtocolAdapter, events: EndpointEvents) {
    this.spec = spec;
    this.side = spec.side;
    this.adapter = adapter;
    this.events = events;
    this.codec = adapter.manifest.payload === 'bytes' ? createCodec(spec.channel.codec, spec.schemas) : null;
    this.masker = new Masker().add(spec.secrets);
    this.state = { ...spec.channel.behavior.initialState };
  }

  private setState(state: EndpointState, reason = '') {
    if (this.status === state) return;
    this.status = state;
    this.events.state(state, this.masker.text(reason));
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  async open(): Promise<void> {
    this.wanted = true;
    this.setState('opening');
    try {
      await this.connect();
    } catch (e) {
      this.wanted = false;
      this.setState('closed', (e as Error).message);
      throw new Error(this.masker.text((e as Error).message || String(e)));
    }
    if (this.side === 'system') this.startGenerators();
  }

  private async connect() {
    const { adapter, spec } = this;
    let current: Endpoint;
    const ctx = {
      receive: (m: Inbound) => this.receive(m),
      // An event from a connection that was already replaced must not start another reconnect.
      lost: (reason: string) => {
        if (this.endpoint === current) this.reconnect(reason, 0);
      },
      dataDir: spec.dataDir,
    };
    if (this.side === 'system') {
      if (!adapter.createSimulator) throw new Error(`${adapter.manifest.label} has no simulator`);
      current = adapter.createSimulator(spec.config, ctx);
    } else current = adapter.createClient(spec.config, ctx);
    this.endpoint = current;
    try {
      const limit = Number(spec.config.connectTimeoutMs ?? 5000) + OPEN_GRACE;
      const opening = current.open();
      opening.catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        opening,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Connect timed out')), limit);
        }),
      ]).finally(() => clearTimeout(timer));
    } catch (e) {
      this.endpoint = null;
      await current.close().catch(() => {});
      throw e;
    }
    this.setState('open');
  }

  async close(): Promise<void> {
    this.wanted = false;
    for (const t of this.timers) clearInterval(t);
    this.timers.clear();
    this.downtime?.abort();
    const endpoint = this.endpoint;
    this.endpoint = null;
    await endpoint?.close();
    this.setState('closed');
  }

  /** Takes the endpoint down now and brings it back after `downMs`. */
  private reconnect(reason: string, downMs: number) {
    if (this.reconnecting) return;
    this.reconnecting = (async () => {
      const endpoint = this.endpoint;
      this.endpoint = null;
      const downtime = new AbortController();
      this.downtime = downtime;
      this.setState('down', reason);
      await endpoint?.close().catch(() => {});
      await sleep(downMs, downtime.signal).catch(() => {});
      this.downtime = null;
      let wait = RECONNECT_MIN;
      while (this.wanted) {
        try {
          await this.connect();
          // close() may have run while the connection was being made.
          if (!this.wanted) await this.close();
          return;
        } catch {
          await sleep(wait);
          wait = Math.min(wait * 2, RECONNECT_MAX);
        }
      }
    })().finally(() => {
      this.reconnecting = null;
    });
  }

  async injectFault(spec: FaultSpec): Promise<void> {
    // A disconnect without a message to trigger it happens at once.
    if (spec.kind === 'disconnect') this.reconnect('fault: disconnect', spec.ms);
    else this.faults.inject(spec);
  }
  async clearFaults(): Promise<void> {
    this.faults.clear();
    this.downtime?.abort();
  }

  // ---- outbound ----------------------------------------------------------------------------

  async execute(request: ExecuteRequest, signal: AbortSignal): Promise<ExecuteResult> {
    const { result } = await this.send(request, request.params as Config, signal);
    return result;
  }

  /** `automatic` sends come from a rule or generator: when one fails, no step reports or repeats it. */
  private async send(
    request: ExecuteRequest,
    params: Config,
    signal: AbortSignal,
    automatic = false,
    replyTo?: unknown,
  ) {
    const { manifest } = this.adapter;
    const decision = this.faults.decide('out');
    const headers = { ...request.headers };
    let payload = request.payload;
    const { source, key } = this.spec.channel.correlation;
    if (request.correlationId && source === 'header' && this.headers && headers[key] === undefined)
      headers[key] = request.correlationId;
    if (
      request.correlationId &&
      source === 'payload' &&
      payload !== null &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      getPath(payload, key) === undefined
    ) {
      payload = structuredClone(payload);
      setPath(payload as Record<string, unknown>, key, request.correlationId);
    }
    const correlationId = request.correlationId || this.correlationOf(headers, payload);
    if (decision.corrupt.length > 0) payload = corruptPayload(payload, decision.corrupt, this.hex);
    // An injected delay stands for a slow network, so it is part of the measured time.
    const begun = now();
    if (decision.delayMs > 0) await sleep(decision.delayMs, signal);

    const base = {
      runId: request.runId ?? NO_RUN,
      operation: request.operation,
      address: request.address,
      correlationId,
      headers,
      payload,
    };
    if (decision.disconnectMs !== null) this.reconnect('fault: disconnect', decision.disconnectMs);
    if (decision.error !== null) {
      this.trace({
        ...base,
        direction: 'out',
        faults: decision.applied,
        status: decision.error,
        error: 'fault: error',
      });
      return {
        result: {
          status: decision.error,
          headers: {},
          payload: null,
          failed: true,
          durationMs: 0,
        } satisfies ExecuteResult,
      };
    }
    if (decision.drop) {
      this.trace({ ...base, direction: 'out', faults: decision.applied, status: 'dropped' });
      if (manifest.reply === 'return') throw new Error('No response: the message was dropped by a fault');
      return {
        result: { status: 'sent', headers: {}, payload: null, failed: false, durationMs: 0 } satisfies ExecuteResult,
      };
    }

    const failed = automatic ? LOST : '';
    let result!: ExecuteResult;
    for (let copy = 0; copy < decision.copies; copy++) {
      const endpoint = this.endpoint;
      const started = copy === 0 ? begun : now();
      const faults = copy === 0 ? decision.applied : [...decision.applied, COPY];
      if (!endpoint) {
        this.trace({ ...base, direction: 'out', ts: started, faults, status: failed, error: 'not connected' });
        throw new Error('Endpoint is disconnected');
      }
      const op: Operation = {
        operation: request.operation,
        address: request.address,
        params,
        headers,
        payload: this.codec ? this.codec.encode(payload) : payload,
        ...(replyTo === undefined ? {} : { replyTo }),
      };
      const out = this.trace({ ...base, direction: 'out', ts: started, faults }, false);
      let answered = false;
      try {
        const raw = await untilAborted(endpoint.execute(op, signal), signal);
        // An answer that comes back as a return value is the inbound message of this exchange.
        const back = manifest.reply === 'return' && this.side === 'peer' ? this.faults.decide('in') : null;
        if (back && back.delayMs > 0) await sleep(back.delayMs, signal);
        const durationMs = now() - started;
        out.durationMs = durationMs;
        out.status = raw.status;
        this.flushTrace(out);
        let body = this.decode(raw.payload);
        if (back && back.corrupt.length > 0) body = corruptPayload(body, back.corrupt, this.hex);
        const status = back?.error ?? raw.status;
        const lost = back !== null && (back.drop || back.disconnectMs !== null);
        if (raw.payload !== undefined || (back && back.applied.length > 0))
          this.trace({
            ...base,
            direction: 'in',
            phase: 'response',
            headers: raw.headers,
            payload: body,
            status: lost ? 'dropped' : status,
            durationMs,
            faults: back?.applied ?? [],
          });
        if (back?.disconnectMs != null) this.reconnect('fault: disconnect', back.disconnectMs);
        if (lost) {
          answered = true;
          throw new Error('No response: the answer was dropped by a fault');
        }
        result = {
          status,
          headers: raw.headers,
          payload: body ?? null,
          failed: back?.error != null || (raw.failed ?? false),
          durationMs,
        };
      } catch (e) {
        if (answered) throw e;
        out.durationMs = now() - started;
        out.status = failed;
        out.error = this.masker.text((e as Error)?.message || String(e));
        this.flushTrace(out);
        throw new Error(out.error);
      }
    }
    return { result };
  }

  // ---- inbound -----------------------------------------------------------------------------

  private decode(payload: unknown): unknown {
    if (payload === undefined) return undefined;
    if (!this.codec) return payload;
    return this.codec.decode(payload instanceof Uint8Array ? payload : EMPTY);
  }

  private correlationOf(headers: Record<string, string>, payload: unknown): string {
    const { source, key } = this.spec.channel.correlation;
    if (source === 'none') return '';
    if (source === 'payload') return toText(getPath(payload, key));
    const wanted = key.toLowerCase();
    for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === wanted) return v;
    return '';
  }

  /**
   * Adapters call this from event handlers and do not wait for it, so an error that escaped would
   * end the Worker. A message that cannot be handled is shown in the trace instead.
   */
  private async receive(message: Inbound): Promise<OperationResult | undefined> {
    try {
      return await this.accept(message);
    } catch (e) {
      const text = this.masker.text((e as Error)?.message || String(e));
      this.trace({
        operation: message.operation,
        address: message.address,
        correlationId: '',
        headers: {},
        payload: null,
        direction: 'in',
        error: `Rule failed: ${text}`,
      });
      return { status: '500', headers: {}, payload: this.encodeReply(this.failure({ error: `Rule failed: ${text}` })) };
    }
  }

  private async accept(message: Inbound): Promise<OperationResult | undefined> {
    const decision = this.faults.decide('in');
    if (decision.delayMs > 0) await sleep(decision.delayMs);
    let payload = this.decode(message.payload);
    const correlationId = this.correlationOf(message.headers, payload);
    if (decision.corrupt.length > 0) payload = corruptPayload(payload, decision.corrupt, this.hex);
    const base = {
      operation: message.operation,
      address: message.address,
      correlationId,
      headers: message.headers,
      payload,
      status: message.status ?? '',
    };
    if (decision.disconnectMs !== null) {
      this.reconnect('fault: disconnect', decision.disconnectMs);
      return undefined;
    }
    if (decision.drop) {
      this.trace({ ...base, direction: 'in', status: 'dropped', faults: decision.applied });
      return undefined;
    }
    // A second delivery is what a receiver has to cope with, so every copy counts as received.
    for (let i = 0; i < decision.copies; i++) this.trace({ ...base, direction: 'in', faults: decision.applied });
    if (this.side !== 'system') return undefined;
    if (decision.error !== null) {
      const body = { error: 'fault injected', status: decision.error };
      if (this.adapter.manifest.reply === 'return') {
        this.traceReply(message, correlationId, decision.error, {}, body, decision);
        return { status: decision.error, headers: {}, payload: this.encodeReply(this.failure(body)) };
      }
      // Without a status the failure is an ordinary answer, and a shared medium has nobody to answer to.
      if (message.replyTo !== undefined)
        await this.runSend({ ...NO_ACTION, type: 'reply' }, {}, message, correlationId, this.failure(body));
      return undefined;
    }
    return this.applyRules(message, payload, correlationId);
  }

  private get hex(): boolean {
    return this.codec !== null && this.spec.channel.codec.format === 'hex';
  }
  private get headers(): boolean {
    return carriesHeaders(this.adapter.manifest, this.spec.config);
  }
  /** A failure as text that every format and character set of a channel can carry. */
  private failure(body: Record<string, string>): string {
    const ascii = JSON.stringify(body).replace(
      /[^ -~]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    return this.hex ? Buffer.from(ascii).toString('hex') : ascii;
  }
  private encodeReply(payload: unknown): unknown {
    return this.codec ? this.codec.encode(payload) : payload;
  }

  private traceReply(
    request: Inbound,
    correlationId: string,
    status: string,
    headers: Record<string, string>,
    payload: unknown,
    decision?: FaultDecision,
  ) {
    this.trace({
      operation: request.operation,
      address: request.address,
      correlationId,
      headers,
      payload,
      status,
      direction: 'out',
      phase: 'response',
      faults: decision?.applied ?? [],
    });
  }

  // ---- simulator behavior ------------------------------------------------------------------

  private scope(extra: Scope = {}): Scope {
    return { env: this.spec.variables, state: this.state, ...extra };
  }

  private renderAction(action: RuleAction, scope: Scope): unknown {
    if (action.mappingId) {
      const mapping = this.spec.mappings.find((m) => m.id === action.mappingId);
      if (!mapping) throw new Error('The rule uses a mapping that does not exist');
      return applyMapping(mapping, getPath(scope, 'request.payload'), scope);
    }
    const format = this.spec.channel.codec.format;
    return renderPayload(action.payload, scope, !this.codec || format === 'json' || format === 'schema');
  }

  private async applyRules(
    message: Inbound,
    payload: unknown,
    correlationId: string,
  ): Promise<OperationResult | undefined> {
    const { manifest } = this.adapter;
    const scope = this.scope({
      request: { operation: message.operation, address: message.address, headers: message.headers, payload },
      correlationId,
    });
    const rule = this.spec.channel.behavior.rules.find(
      (r) => r.enabled && globMatch(r.address, message.address) && evaluateGroup(r.when, scope, 'empty'),
    );
    if (!rule) return { status: '', headers: {} };
    // A rule that only sends something else still accepts the request.
    let answer: OperationResult = { status: '200', headers: {} };
    const later: RuleAction[] = [];
    for (const action of rule.actions) {
      if (action.type === 'setState') {
        // Nothing awaits between reading and writing state, so concurrent requests cannot interleave here.
        this.state[action.stateKey] = this.renderAction(action, scope) ?? '';
      } else if (action.type === 'reply' && manifest.reply === 'return') {
        await sleep(action.delayMs);
        const decision = this.faults.decide('out');
        if (decision.delayMs > 0) await sleep(decision.delayMs);
        const body = corruptPayload(this.renderAction(action, scope), decision.corrupt, this.hex);
        const status = decision.error ?? (renderText(action.status, scope) || '200');
        const headers = renderRecord(action.headers, scope);
        this.traceReply(message, correlationId, decision.drop ? 'dropped' : status, headers, body, decision);
        if (decision.disconnectMs !== null) this.reconnect('fault: disconnect', decision.disconnectMs);
        if (decision.drop || decision.disconnectMs !== null) return undefined;
        answer = { status, headers, payload: this.encodeReply(body) };
      } else later.push(action);
    }
    for (const action of later) void this.runSend(action, scope, message, correlationId);
    return answer;
  }

  private async runSend(action: RuleAction, scope: Scope, message: Inbound, correlationId: string, body?: string) {
    try {
      await sleep(action.delayMs);
      await this.send(
        {
          operation: action.operation || this.adapter.manifest.systemOperation,
          address: renderText(action.address, scope),
          params: {},
          headers: renderRecord(action.headers, scope),
          payload: body ?? this.renderAction(action, scope),
          correlationId,
          timeoutMs: 30_000,
        },
        {},
        AbortSignal.timeout(30_000),
        true,
        action.type === 'reply' ? message.replyTo : undefined,
      );
    } catch (e) {
      this.trace({
        operation: 'rule',
        address: action.address,
        correlationId,
        headers: {},
        payload: null,
        direction: 'out',
        error: `Rule failed: ${(e as Error).message}`,
      });
    }
  }

  private startGenerators() {
    for (const g of this.spec.channel.behavior.generators) {
      if (!g.enabled) continue;
      let busy = false;
      const timer = setInterval(async () => {
        // A slow receiver must not pile up overlapping sends.
        if (busy || !this.endpoint) return;
        busy = true;
        const action: RuleAction = {
          ...NO_ACTION,
          operation: g.operation,
          address: g.address,
          payload: g.payload,
        };
        await this.runSend(action, this.scope(), { operation: '', address: '', headers: {}, payload: null }, '');
        busy = false;
      }, g.intervalMs);
      this.timers.add(timer);
    }
  }

  // ---- trace -------------------------------------------------------------------------------

  private trace(
    m: Pick<TraceMessage, 'operation' | 'address' | 'correlationId' | 'headers' | 'payload' | 'direction'> &
      Partial<TraceMessage>,
    flush = true,
  ): TraceMessage {
    const { channel } = this.spec;
    const full: TraceMessage = {
      runId: NO_RUN,
      systemId: channel.systemId,
      channelId: channel.id,
      protocol: channel.protocol,
      side: this.side,
      phase: 'message',
      status: '',
      ts: now(),
      durationMs: 0,
      error: '',
      faults: [],
      ...m,
      size: sizeOf(m.payload),
    };
    if (flush) this.flushTrace(full);
    return full;
  }

  private flushTrace(m: TraceMessage) {
    m.payload ??= null;
    m.error = this.masker.text(m.error);
    this.events.trace([m]);
  }
}
