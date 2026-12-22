import type { MessageCodec } from '../core/codec.ts';
import { attachCorrelation } from '../core/correlation.ts';
import { corruptPayload, FaultPipeline } from '../core/fault.ts';
import {
  type Config,
  carriesHeaders,
  type Endpoint,
  type Operation,
  type OperationResult,
  type ProtocolAdapter,
} from '../core/port.ts';
import { renderPayload, renderRecord, renderText, renderValue, type Scope, toText } from '../core/template.ts';
import type { EndpointSpec } from '../engine/endpoint-runtime.ts';
import { maskHeaders } from '../engine/masking.ts';
import type { FaultSpec, NodeOf, TraceMessage } from '../shared/model.ts';
import { BoundedQueue } from './queue.ts';
import type { StreamEvent } from './types.ts';

export interface SinkDeps {
  node: NodeOf<'sink'>;
  spec: EndpointSpec;
  adapter: ProtocolAdapter;
  codec: MessageCodec | null;
  queueSize: number;
  signal: AbortSignal;
  scope(event: StreamEvent): Scope;
  delivered(event: StreamEvent, now: number): void;
  /** Could not be delivered however often it was tried. */
  bury(event: StreamEvent, error: string, attempts: number): Promise<void>;
  retried(count: number): void;
  reconnected(): void;
  /** `null` when everything is fine again. */
  trouble(reason: string | null): void;
  trace(message: TraceMessage): void;
}
interface Item {
  event: StreamEvent;
  op: Operation;
  payload: unknown;
  startedAt: number;
}

const CONNECTION_CODES =
  /ECONNREFUSED|ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|socket hang up|not connected|connection (is )?(closed|lost|terminated)|Cannot connect|broker/i;
const WAIT_MIN = 200;
const WAIT_MAX = 5000;
/** A message that breaks the connection every time is the problem itself, and not the network. */
const MAX_BREAKS = 5;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

/**
 * One output of a stream. While the other side is away it waits and the stream fills up behind it;
 * what the other side refuses is tried again, alone, and then put aside so the rest can go on.
 */
export class Sink {
  readonly id: string;
  readonly limit: number;
  private readonly deps: SinkDeps;
  private readonly lanes: BoundedQueue<StreamEvent>[] = [];
  private readonly faults = new FaultPipeline();
  private readonly canCarryHeaders: boolean;
  private readonly hex: boolean;
  private next = 0;
  private endpoint: Endpoint | null = null;
  private connecting: Promise<void> | null = null;
  private downUntil = 0;
  private everOpen = false;

  constructor(deps: SinkDeps) {
    const { data } = deps.node;
    this.deps = deps;
    this.id = deps.node.id;
    const size = Math.max(1, Math.ceil(deps.queueSize / data.lanes));
    this.limit = size * data.lanes;
    this.canCarryHeaders = carriesHeaders(deps.adapter.manifest, deps.spec.config);
    this.hex = deps.codec !== null && deps.spec.channel.codec.format === 'hex';
    for (let i = 0; i < data.lanes; i++) this.lanes.push(new BoundedQueue(size));
  }
  /** Connects before the first event is read. A target that is away is waited for later. */
  async open(): Promise<void> {
    try {
      await this.connect();
    } catch (e) {
      this.deps.signal.throwIfAborted();
      this.deps.trouble((e as Error).message);
    }
  }
  start(): Promise<void>[] {
    return this.lanes.map((lane) => this.work(lane));
  }
  get size(): number {
    return this.lanes.reduce((n, l) => n + l.size, 0);
  }
  get peak(): number {
    return this.lanes.reduce((n, l) => n + l.peak, 0);
  }

  offer(event: StreamEvent): true | Promise<void> {
    const { laneKey, lanes } = this.deps.node.data;
    if (lanes === 1) return this.lanes[0]!.put(event);
    const lane = laneKey.trim()
      ? hash(toText(renderValue(laneKey.includes('{{') ? laneKey : `{{${laneKey}}}`, this.deps.scope(event)))) % lanes
      : this.next++ % lanes;
    return this.lanes[lane]!.put(event);
  }

  inject(spec: FaultSpec | null) {
    if (spec === null) {
      this.faults.clear();
      this.downUntil = 0;
    } else if (spec.kind === 'disconnect') void this.disconnect(spec.ms);
    else this.faults.inject(spec);
  }

  async close(): Promise<void> {
    for (const l of this.lanes) l.close();
    const endpoint = this.endpoint;
    this.endpoint = null;
    await endpoint?.close().catch(() => {});
  }

  // ---- connection --------------------------------------------------------------------------

  private async disconnect(downMs: number) {
    this.downUntil = Math.max(this.downUntil, Date.now() + downMs);
    await this.drop();
  }
  private async drop() {
    const endpoint = this.endpoint;
    this.endpoint = null;
    await endpoint?.close().catch(() => {});
  }
  private async connect() {
    if (Date.now() < this.downUntil) throw new Error('fault: disconnect');
    const { adapter, spec } = this.deps;
    const endpoint = adapter.createClient(spec.config, {
      receive: async () => undefined,
      lost: () => {
        if (this.endpoint === endpoint) void this.drop();
      },
      dataDir: spec.dataDir,
    });
    try {
      await endpoint.open();
    } catch (e) {
      await endpoint.close().catch(() => {});
      throw e;
    }
    if (this.deps.signal.aborted) {
      await endpoint.close().catch(() => {});
      throw this.deps.signal.reason;
    }
    this.endpoint = endpoint;
    if (this.everOpen) this.deps.reconnected();
    this.everOpen = true;
  }
  /** Waits as long as it takes. Lanes share the attempt. */
  private connected(): Promise<void> {
    if (this.endpoint) return Promise.resolve();
    this.connecting ??= (async () => {
      let wait = WAIT_MIN;
      while (!this.endpoint) {
        try {
          await this.connect();
        } catch (e) {
          this.deps.signal.throwIfAborted();
          this.deps.trouble((e as Error).message);
          await sleep(wait, this.deps.signal);
          wait = Math.min(wait * 2, WAIT_MAX);
        }
      }
      this.deps.trouble(null);
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  // ---- delivery ----------------------------------------------------------------------------

  private async work(lane: BoundedQueue<StreamEvent>): Promise<void> {
    const { data } = this.deps.node;
    for (;;) {
      const events = await lane.take(data.batchSize, data.lingerMs);
      if (events.length === 0) return;
      const items: Item[] = [];
      for (const event of events) {
        try {
          items.push(this.prepare(event));
        } catch (e) {
          await this.deps.bury(event, (e as Error).message, 1);
        }
      }
      if (items.length > 0) await this.deliver(items, 0, 0);
    }
  }

  private prepare(event: StreamEvent): Item {
    const { node, spec, codec } = this.deps;
    const { data } = node;
    const scope = this.deps.scope(event);
    const headers = renderRecord(data.headers, scope);
    let payload = renderPayload(data.payload, scope, codec === null || spec.channel.codec.format !== 'text');
    payload = attachCorrelation(spec.channel, this.canCarryHeaders, event.correlationId, headers, payload);
    const params: Config = {};
    for (const [k, v] of Object.entries(data.params))
      params[k] = typeof v === 'string' ? toText(renderValue(v, scope)) : (v as Config[string]);
    return {
      event,
      payload,
      startedAt: 0,
      op: {
        operation: data.operation,
        address: renderText(data.address, scope),
        params,
        headers,
        payload: codec ? codec.encode(payload) : payload,
      },
    };
  }

  /** Tries until every item is delivered or buried. */
  private async deliver(items: Item[], attempts: number, breaks: number): Promise<void> {
    const { data } = this.deps.node;
    let error = '';
    let outage = false;
    let left = items;
    await this.connected();
    const now = performance.timeOrigin + performance.now();
    for (const i of items) i.startedAt = now;
    try {
      const results = await this.send(items);
      const done = performance.timeOrigin + performance.now();
      left = [];
      results.forEach((r, i) => {
        const item = items[i]!;
        const failure = r instanceof Error ? r.message : r.failed ? `Status ${r.status}` : null;
        if (failure === null) {
          this.report(item, (r as OperationResult).status, '', done);
          this.deps.delivered(item.event, done);
        } else {
          error = failure;
          outage ||= r instanceof Error && CONNECTION_CODES.test(`${(r as NodeJS.ErrnoException).code} ${r.message}`);
          left.push(item);
        }
      });
      if (left.length === 0) return;
      if (outage) await this.drop();
    } catch (e) {
      this.deps.signal.throwIfAborted();
      const { code, message } = e as NodeJS.ErrnoException;
      error = message || String(e);
      // Whatever state the connection is in, the next attempt begins with a new one.
      const lost = this.endpoint === null;
      outage = lost || (e as Error).name === 'TimeoutError' || CONNECTION_CODES.test(`${code} ${message}`);
      if (outage) await this.drop();
    }
    for (const i of left) this.report(i, '', error);
    if (outage && breaks < MAX_BREAKS) {
      this.deps.trouble(error);
      await sleep(Math.min(WAIT_MIN * 2 ** breaks, WAIT_MAX), this.deps.signal);
      this.deps.retried(left.length);
      return this.deliver(left, attempts, breaks + 1);
    }
    // One bad event must not take the others of its batch down with it.
    if (left.length > 1) {
      // Refused as a whole, perhaps only for its size: half of it may pass.
      const part = left === items ? Math.ceil(left.length / 2) : 1;
      for (let i = 0; i < left.length; i += part) await this.deliver(left.slice(i, i + part), attempts, 0);
      return;
    }
    const used = attempts + 1;
    if (used >= data.retry.attempts) {
      await this.deps.bury(left[0]!.event, error, used);
      return;
    }
    await sleep(Math.min(data.retry.delayMs * data.retry.backoff ** attempts, 60_000), this.deps.signal);
    this.deps.retried(1);
    return this.deliver(left, used, 0);
  }

  private async send(items: Item[]): Promise<(OperationResult | Error)[]> {
    const endpoint = this.endpoint!;
    const limit = AbortSignal.any([this.deps.signal, AbortSignal.timeout(this.deps.node.data.timeoutMs)]);
    const disturbed = this.faults.active > 0 ? await this.disturb(items) : null;
    const ops = disturbed ? disturbed.ops : items.map((i) => i.op);
    const run = async (): Promise<(OperationResult | Error)[]> => {
      if (ops.length === 0) return [];
      if (endpoint.executeBatch && ops.length > 1) return endpoint.executeBatch(ops, limit);
      // Lanes keep the order, so within a lane one event goes after the other.
      if (this.deps.node.data.laneKey.trim() || ops.length === 1) {
        const out: (OperationResult | Error)[] = [];
        for (const op of ops) out.push(await endpoint.execute(op, limit).catch((e: Error) => e));
        return out;
      }
      return Promise.all(ops.map((op) => endpoint.execute(op, limit).catch((e: Error) => e)));
    };
    const results = await raceAbort(run(), limit);
    return disturbed ? disturbed.spread(results) : results;
  }

  /** Faults of a test: what is sent, and what the sender believes about it. */
  private async disturb(items: Item[]) {
    const ops: Operation[] = [];
    const outcome: (number | Error)[] = [];
    let delay = 0;
    let down = -1;
    for (const item of items) {
      const d = this.faults.decide('out');
      delay = Math.max(delay, d.delayMs);
      if (d.disconnectMs !== null) down = Math.max(down, d.disconnectMs);
      if (d.error !== null) outcome.push(new Error(`fault: error ${d.error}`));
      // Lost on the way: the sender gets no answer, so it tries again.
      else if (d.drop) outcome.push(new Error('fault: no response'));
      else {
        outcome.push(ops.length);
        const payload = d.corrupt.length > 0 ? corruptPayload(item.payload, d.corrupt, this.hex) : item.payload;
        const { codec } = this.deps;
        const op = d.corrupt.length > 0 ? { ...item.op, payload: codec ? codec.encode(payload) : payload } : item.op;
        for (let i = 0; i < d.copies; i++) ops.push(op);
      }
    }
    if (delay > 0) await sleep(delay, this.deps.signal);
    if (down >= 0) {
      await this.disconnect(down);
      throw new Error('fault: connection lost');
    }
    return {
      ops,
      spread: (results: (OperationResult | Error)[]) => outcome.map((o) => (typeof o === 'number' ? results[o]! : o)),
    };
  }

  private report(item: Item, status: string, error: string, at = performance.timeOrigin + performance.now()) {
    const { event, op } = item;
    if (!event.traced && !error) return;
    const { channel } = this.deps.spec;
    this.deps.trace({
      runId: '',
      correlationId: event.correlationId,
      systemId: channel.systemId,
      channelId: channel.id,
      protocol: channel.protocol,
      side: 'peer',
      direction: 'out',
      phase: 'message',
      operation: op.operation,
      address: op.address,
      status,
      headers: maskHeaders(op.headers),
      payload: item.payload ?? null,
      size: op.payload instanceof Uint8Array ? op.payload.byteLength : 0,
      ts: item.startedAt,
      durationMs: at - item.startedAt,
      error,
      faults: [],
    });
  }
}

export function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}
/** A driver that ignores the signal must not hold up the lane for ever. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    if (signal.aborted) return aborted();
    signal.addEventListener('abort', aborted, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}
