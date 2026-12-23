import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createCodec } from '../core/codec.ts';
import { evaluateGroup } from '../core/condition.ts';
import { correlationOf } from '../core/correlation.ts';
import { corruptPayload, FaultPipeline } from '../core/fault.ts';
import { GraphIndex } from '../core/graph.ts';
import { Histogram, type HistogramData } from '../core/histogram.ts';
import { applyMapping } from '../core/mapping.ts';
import type { ProtocolAdapter } from '../core/port.ts';
import { Tally } from '../core/tally.ts';
import { renderPayload, renderRecord, renderValue, type Scope, toText } from '../core/template.ts';
import type { EndpointSpec } from '../engine/endpoint-runtime.ts';
import { Masker, maskHeaders } from '../engine/masking.ts';
import type { FaultSpec, FlowNode, NodeOf, TraceMessage } from '../shared/model.ts';
import { GroupToken, Progress, type Token } from './progress.ts';
import { BoundedQueue } from './queue.ts';
import { hash, Sink } from './sink.ts';
import { createSource, type Source, type SourceRecord } from './sources.ts';
import { type DeadLetter, StreamStore } from './store.ts';
import {
  type KeptEvent,
  NO_COUNTS,
  type PipelineJob,
  type StreamEvent,
  type StreamFault,
  type StreamLink,
  type StreamState,
  type StreamStats,
} from './types.ts';

const READ_BATCH = 500;
const WAIT_MS = 100;
const STATS_MS = 1000;
const RECONNECT_MIN = 200;
const RECONNECT_MAX = 5000;
/** The loop lets timers and connections have their turn at least this often. */
const TURN_MS = 10;
const MAX_TRACES = 1000;
const MAX_KEPT = 1_000_000;
/** Events that may wait in windows together. Beyond that the oldest window is closed early. */
const MAX_HELD = 500_000;

const pathOf = (key: string) => (key.includes('{{') ? key : `{{${key}}}`);
const wallClock = () => performance.timeOrigin + performance.now();

interface Bucket {
  key: unknown;
  from: number;
  count: number;
  /** One accumulator per aggregate. */
  values: { n: number; sum: number; min: number; max: number; first: unknown; last: unknown }[];
  tokens: Token[];
  latest: StreamEvent;
  /** Made from the names of all events in it, so the same events always give the same name. */
  digest: [number, number];
}
interface Input {
  node: NodeOf<'source'>;
  source: Source | null;
  progress: Progress;
  faults: FaultPipeline;
  sinceTs: number | null;
  downUntil: number;
  /** Set while the connection has to be made again. */
  broken: string | null;
  lag: Record<string, number>;
  /** How often in a row there was nothing to read. */
  quiet: number;
}
interface Output {
  offer(event: StreamEvent): true | Promise<void>;
  start(): Promise<void>[];
  close(): Promise<void>;
  size: number;
  peak: number;
  limit: number;
}

/**
 * A stream that keeps running: events go from the sources through the steps to the outputs without
 * a new object for every one of them being scheduled anywhere. Every queue has a limit, and a
 * position is saved only when everything before it is delivered or put aside.
 */
export class PipelineRuntime {
  private readonly job: PipelineJob;
  private readonly link: StreamLink;
  private readonly adapters: (spec: EndpointSpec) => Promise<ProtocolAdapter>;
  private readonly index: GraphIndex;
  private readonly store: StreamStore;
  private readonly masker = new Masker();
  private readonly inputs: Input[] = [];
  private readonly outputs = new Map<string, Output>();
  private readonly sinks = new Map<string, Sink>();
  private readonly windows = new Map<string, Map<string, Bucket>>();
  private held = 0;
  /** Windows that are due but cannot be delivered yet. Nothing more is read meanwhile. */
  private closing: Promise<void> | null = null;
  private retrying = false;
  private epoch = '';
  private readonly seen = new Map<string, Map<string, number>>();
  private seenNew: { nodeId: string; key: string; seq: number }[] = [];
  private seq = 0;
  private readonly allowance = new Map<string, { tokens: number; at: number }>();
  private readonly counters = { ...NO_COUNTS };
  private readonly latency = new Histogram();
  private traces: TraceMessage[] = [];
  private state: StreamState = 'starting';
  private reason = '';
  private readonly troubles = new Map<string, string>();
  /** Steps whose other side is away. Longer than a trouble, which ends when nobody waits any more. */
  private readonly away = new Set<string>();
  private readonly errors = new Tally();
  private readonly controller = new AbortController();
  private reading = true;
  private draining = false;
  private timers: NodeJS.Timeout[] = [];
  private workers: Promise<void>[] = [];
  private loops: Promise<void>[] = [];
  private committing: Promise<void> | null = null;
  private busy = performance.eventLoopUtilization();
  private buried = 0;
  private readonly env: Scope;
  /** Resolves when the stream has ended by itself, with the reason. */
  readonly ended: Promise<string>;
  private end!: (reason: string) => void;

  constructor(job: PipelineJob, link: StreamLink, adapters: (spec: EndpointSpec) => Promise<ProtocolAdapter>) {
    this.job = job;
    this.link = link;
    this.adapters = adapters;
    this.index = new GraphIndex(job.pipeline.graph);
    this.store = new StreamStore(job.store);
    this.env = { env: job.env };
    this.ended = new Promise((resolve) => {
      this.end = resolve;
    });
    for (const spec of Object.values(job.endpoints)) this.masker.add(spec.secrets);
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  async start(): Promise<void> {
    await this.open();
    this.begin();
  }
  /** Connects everything, but reads nothing yet. */
  async open(): Promise<void> {
    const { graph } = this.job.pipeline;
    this.buried = this.store.deadCount();
    if (this.job.worker === 0) this.store.releaseRetries();
    const again = this.job.worker === 0 && this.job.sinceTs !== null;
    this.epoch = this.store.epoch(again);
    // Going back means doing it again, also what was done before.
    if (again) this.store.forgetSeen();
    Object.assign(this.env, renderRecord(this.job.pipeline.variables, { env: this.job.env }));
    for (const node of graph.nodes) {
      if (node.kind === 'sink') await this.addSink(node);
      else if (node.kind === 'trigger') this.outputs.set(node.id, this.trigger(node));
      else if (node.kind === 'dedupe') {
        const known = this.store.seen(node.id, node.data.size);
        this.seen.set(node.id, new Map(known.map((k) => [k.key, k.seq])));
        this.seq = Math.max(this.seq, known.at(-1)?.seq ?? 0);
      } else if (node.kind === 'window') this.windows.set(node.id, new Map());
    }
    // Outputs first: nothing is read before there is somewhere to put it.
    await Promise.all([...this.sinks.values()].map((s) => s.open()));
    for (const node of graph.nodes) {
      if (node.kind !== 'source') continue;
      const input: Input = {
        node,
        source: null,
        progress: new Progress(),
        faults: new FaultPipeline(),
        sinceTs: this.job.sinceTs,
        downUntil: 0,
        broken: null,
        lag: {},
        quiet: 0,
      };
      this.inputs.push(input);
      try {
        await this.connect(input);
      } catch (e) {
        // The other side may come later. Going back in time is a request, so that has to work now.
        if (this.job.sinceTs !== null) throw e;
        input.broken = (e as Error).message;
        this.trouble(node.id, input.broken);
      }
    }
  }
  /** Reads from now on. */
  begin() {
    const [trouble] = this.troubles.values();
    this.setState(trouble === undefined ? 'running' : 'waiting', trouble);
    this.workers = [...this.outputs.values()].flatMap((o) => o.start());
    // An output that ends with an error has met something nobody can handle here.
    for (const w of this.workers) w.catch((e) => this.fail(e as Error));
    this.loops = this.inputs.map((i) => this.run(i).catch((e) => this.fail(e as Error)));
    this.timers = [
      setInterval(() => void this.commit(), this.job.pipeline.commitMs),
      setInterval(() => this.report(), STATS_MS),
      setInterval(() => this.flushTraces(), 100),
      setInterval(() => this.closeDue(), WAIT_MS),
    ];
    if (this.job.worker === 0) this.timers.push(setInterval(() => void this.retryDead(), STATS_MS));
  }

  private fail(e: Error) {
    if (this.controller.signal.aborted) return;
    this.setState('failed', e.message);
    this.end(e.message);
  }
  private setState(state: StreamState, reason = '') {
    this.state = state;
    this.reason = this.masker.text(reason);
  }
  private trouble(where: string, reason: string | null, away = reason !== null) {
    if (reason === null) this.troubles.delete(where);
    else {
      // Every attempt fails until it is over, and that is one error.
      if (!this.away.has(where)) this.errors.outage(this.masker.text(reason), where);
      this.troubles.set(where, reason);
    }
    if (away) this.away.add(where);
    else this.away.delete(where);
    if (this.state !== 'running' && this.state !== 'waiting') return;
    const [first] = this.troubles.values();
    if (first === undefined) this.setState('running');
    else this.setState('waiting', first);
  }

  /** Ends without losing anything: what is on its way is delivered first, for as long as `timeoutMs`. */
  async stop(mode: 'stop' | 'drain', timeoutMs: number): Promise<{ complete: boolean }> {
    const limit = Date.now() + timeoutMs;
    const before = (work: Promise<unknown>) =>
      Promise.race([
        work.then(
          () => true,
          () => false,
        ),
        new Promise<false>((r) => setTimeout(() => r(false), Math.max(0, limit - Date.now()))),
      ]);
    if (this.state !== 'failed') this.setState('draining');
    let complete = true;
    if (mode === 'drain') {
      // Goes on until the sources have nothing more to give.
      this.draining = true;
      complete = await before(Promise.all(this.loops));
    }
    this.reading = false;
    complete = (await before(Promise.all(this.loops))) && complete;
    complete = (await before(this.closeWindows(true))) && complete;
    complete = (await before(Promise.all(this.inputs.map((i) => i.progress.settled())))) && complete;
    await this.shut();
    return { complete };
  }

  private async shut() {
    for (const t of this.timers) clearInterval(t);
    this.controller.abort(new Error('The stream was stopped'));
    await this.committing;
    await this.commit();
    for (const o of this.outputs.values()) await o.close();
    for (const i of this.inputs) await i.source?.close().catch(() => {});
    if (this.state !== 'failed') this.setState('stopped');
    this.flushTraces();
    this.report();
    this.store.close();
  }

  // ---- sources -----------------------------------------------------------------------------

  private async connect(input: Input): Promise<void> {
    const { node } = input;
    const { pipeline } = this.job;
    const spec = this.job.endpoints[node.id]!;
    const adapter = await this.adapters(spec);
    const source = createSource({
      nodeId: node.id,
      data: node.data,
      spec,
      adapter,
      codec: adapter.manifest.payload === 'bytes' ? createCodec(spec.channel.codec, spec.schemas) : null,
      store: this.store,
      worker: this.job.worker,
      settings: {
        pipelineId: pipeline.id,
        inboxSize: pipeline.inboxSize,
        retentionMs: pipeline.retentionHours * 3_600_000,
        buffer: pipeline.queueSize,
      },
      env: this.job.env,
      sinceTs: input.sinceTs,
      resume: (partition) => input.progress.last(partition),
      lost: (reason) => {
        if (input.source === source) input.broken ??= reason;
      },
      dropped: (n) => {
        this.counters.dropped += n;
        this.errors.add('Dropped, because everything that holds events was full', node.id, n);
      },
    });
    try {
      await source.open();
    } catch (e) {
      await source.close().catch(() => {});
      throw e;
    }
    // Going back happens once, not again with every new connection.
    input.sinceTs = null;
    input.broken = null;
    input.source = source;
  }

  private async reopen(input: Input): Promise<void> {
    const old = input.source;
    this.trouble(input.node.id, input.broken);
    // What was read stays on its way. The new connection begins behind it, or hands it out again,
    // in which case it is recognized.
    await this.commit();
    input.source = null;
    await old?.close().catch(() => {});
    let wait = RECONNECT_MIN;
    while (this.reading) {
      try {
        const down = input.downUntil - Date.now();
        if (down > 0) throw new Error('fault: disconnect');
        await this.connect(input);
        this.counters.reconnects++;
        this.trouble(input.node.id, null);
        return;
      } catch (e) {
        this.trouble(input.node.id, (e as Error).message);
        await pause(wait);
        wait = Math.min(wait * 2, RECONNECT_MAX);
      }
    }
  }

  private async run(input: Input): Promise<void> {
    let turn = performance.now();
    while (this.reading) {
      if (input.broken !== null || !input.source) {
        await this.reopen(input);
        continue;
      }
      let records: SourceRecord[];
      try {
        records = await input.source.read(READ_BATCH, WAIT_MS);
      } catch (e) {
        input.broken ??= (e as Error).message;
        continue;
      }
      if (records.length === 0) {
        input.quiet++;
        if (this.draining && (await this.exhausted(input))) return;
        continue;
      }
      input.quiet = 0;
      for (const record of records) {
        if (record.repeats && input.progress.knows(record.partition, record.position, record.ts)) continue;
        while (this.closing) await this.closing;
        this.counters.read++;
        const waiting = this.accept(input, record);
        if (waiting) await waiting;
        if (performance.now() - turn > TURN_MS) {
          await new Promise((r) => setImmediate(r));
          turn = performance.now();
        }
      }
    }
  }
  private async exhausted(input: Input): Promise<boolean> {
    const lag = await input.source!.lag().catch(() => ({ unknown: 1 }));
    // What was read but not committed still counts as lag at the source.
    if (Object.values(lag).every((n) => n === 0)) return true;
    if (input.progress.open > 0) {
      // Nothing comes any more, so windows that are not full never will be.
      if (this.held > 0 && this.inputs.every((i) => i.quiet > 2)) await this.closeWindows(true);
      return false;
    }
    await this.commit();
    return Object.values(await input.source!.lag().catch(() => ({ unknown: 1 }))).every((n) => n === 0);
  }

  private accept(input: Input, record: SourceRecord): Promise<void> | undefined {
    const { node } = input;
    const { channel } = this.job.endpoints[node.id]!;
    const token = input.progress.begin(record.partition, record.position, record.ts);
    const origin = `${record.partition}:${record.name ?? record.position}`;
    const event: StreamEvent = {
      payload: null,
      headers: record.headers,
      address: record.address,
      key: record.key,
      ts: record.ts,
      correlationId: '',
      origin,
      source: `${node.id}/${channel.id}`,
      token,
      traced: this.job.pipeline.traceSample >= 1 || Math.random() < this.job.pipeline.traceSample,
    };
    try {
      event.payload = record.decode();
    } catch (e) {
      return this.bury(node.id, event, (e as Error).message, 1);
    }
    event.correlationId = correlationOf(channel, record.headers, event.payload) || origin;
    let copies = 1;
    let delay = 0;
    if (input.faults.active > 0) {
      const d = input.faults.decide('in');
      delay = d.delayMs;
      copies = d.copies;
      if (d.corrupt.length > 0) event.payload = corruptPayload(event.payload, d.corrupt);
      if (d.disconnectMs !== null) {
        input.downUntil = Date.now() + d.disconnectMs;
        input.broken ??= 'fault: disconnect';
      }
      if (d.drop) {
        this.traceIn(node, event, record, 'dropped', d.applied);
        this.counters.dropped++;
        token.done();
        return undefined;
      }
      if (d.error !== null) return this.bury(node.id, event, `fault: error ${d.error}`, 1);
      if (d.applied.length > 0) event.traced = true;
    }
    if (event.traced) this.traceIn(node, event, record, '', []);
    if (delay === 0 && copies === 1) return this.pass(event, node.id, 'out');
    return (async () => {
      if (delay > 0) await pause(delay);
      for (let i = 1; i < copies; i++) {
        token.hold();
        await this.pass(event, node.id, 'out');
      }
      await this.pass(event, node.id, 'out');
    })();
  }

  // ---- steps -------------------------------------------------------------------------------

  private scope(e: StreamEvent): Scope {
    return {
      ...this.env,
      payload: e.payload,
      headers: e.headers,
      address: e.address,
      key: e.key,
      ts: e.ts,
      correlationId: e.correlationId,
    };
  }

  /** Hands the event to everything that follows. Its token is given back when that is done. */
  private pass(event: StreamEvent, from: string, handle: string): Promise<void> | undefined {
    const next = this.index.next(from, handle);
    if (next.length === 0) {
      event.token.done();
      return undefined;
    }
    let waiting: Promise<void>[] | null = null;
    for (let i = 1; i < next.length; i++) event.token.hold();
    for (const id of next) {
      const w = this.step(event, this.index.nodes.get(id)!);
      if (!w) continue;
      waiting ??= [];
      waiting.push(w);
    }
    return waiting ? (waiting.length === 1 ? waiting[0] : Promise.all(waiting).then(() => {})) : undefined;
  }

  private step(event: StreamEvent, node: FlowNode): Promise<void> | undefined {
    try {
      switch (node.kind) {
        case 'filter':
          if (evaluateGroup(node.data.when, this.scope(event), 'empty')) return this.pass(event, node.id, 'out');
          this.counters.filtered++;
          event.token.done();
          return undefined;
        case 'route':
          return this.pass(
            event,
            node.id,
            evaluateGroup(node.data.when, this.scope(event), 'empty') ? 'true' : 'false',
          );
        case 'transform':
          return this.pass({ ...event, payload: this.transform(node, event) }, node.id, 'out');
        case 'dedupe':
          return this.dedupe(node, event);
        case 'window':
          return this.collect(node, event);
        case 'throttle':
          return this.throttle(node, event);
        case 'sink':
        case 'trigger': {
          const waiting = this.outputs.get(node.id)!.offer(event);
          return waiting === true ? undefined : waiting;
        }
        default:
          throw new Error(`A stream has no step of the kind ${node.kind}`);
      }
    } catch (e) {
      return this.bury(node.id, event, (e as Error).message, 1);
    }
  }

  private transform(node: NodeOf<'transform'>, event: StreamEvent): unknown {
    const scope = this.scope(event);
    if (!node.data.mappingId) return renderPayload(node.data.template, scope, true);
    const mapping = this.job.mappings.find((m) => m.id === node.data.mappingId);
    if (!mapping) throw new Error('The mapping does not exist');
    return applyMapping(mapping, event.payload, scope);
  }

  private dedupe(node: NodeOf<'dedupe'>, event: StreamEvent): Promise<void> | undefined {
    const keys = this.seen.get(node.id)!;
    const key = toText(renderValue(pathOf(node.data.key), this.scope(event)));
    // Without a key there is nothing to compare, and dropping it would lose it.
    if (key !== '' && keys.has(key)) {
      this.counters.duplicates++;
      event.token.done();
      return undefined;
    }
    if (key === '') return this.pass(event, node.id, 'out');
    // By time, so that the Workers of a stream agree on which keys are the oldest.
    const seq = Math.max(this.seq + 1, Date.now() * 1000);
    this.seq = seq;
    keys.set(key, seq);
    if (keys.size > node.data.size) keys.delete(keys.keys().next().value!);
    // Remembered on disk only once the event is delivered; until then it may have to come again.
    const token = new GroupToken([event.token]);
    const done = token.done.bind(token);
    let open = 1;
    const own: Token = {
      hold: () => {
        open++;
        token.hold();
      },
      done: () => {
        if (--open === 0) this.seenNew.push({ nodeId: node.id, key, seq });
        done();
      },
    };
    return this.pass({ ...event, token: own }, node.id, 'out');
  }

  private throttle(node: NodeOf<'throttle'>, event: StreamEvent): Promise<void> | undefined {
    const { perSecond } = node.data;
    const now = performance.now();
    const a = this.allowance.get(node.id) ?? { tokens: Math.max(1, perSecond / 10), at: now };
    // Unused time counts for a tenth of a second at most, so a pause is not followed by a flood.
    a.tokens = Math.min(Math.max(1, perSecond / 10), a.tokens + ((now - a.at) * perSecond) / 1000);
    a.at = now;
    a.tokens -= 1;
    this.allowance.set(node.id, a);
    if (a.tokens >= 0) return this.pass(event, node.id, 'out');
    return pause((-a.tokens / perSecond) * 1000).then(() => this.pass(event, node.id, 'out'));
  }

  // ---- windows -----------------------------------------------------------------------------

  private collect(node: NodeOf<'window'>, event: StreamEvent): Promise<void> | undefined {
    const { data } = node;
    const open = this.windows.get(node.id)!;
    const scope = this.scope(event);
    const key = data.key.trim() ? renderValue(pathOf(data.key), scope) : null;
    const name = JSON.stringify(key) ?? '';
    let bucket = open.get(name);
    let waiting: Promise<void> | undefined;
    if (!bucket) {
      // The oldest one is closed early rather than letting keys fill the memory.
      if (open.size > 0 && (open.size >= data.maxKeys || this.held >= MAX_HELD)) {
        const [oldest] = open.keys();
        waiting = this.closeWindow(node, oldest!);
      }
      bucket = {
        key,
        from: Date.now(),
        count: 0,
        values: data.aggregates.map(() => ({
          n: 0,
          sum: 0,
          min: Number.POSITIVE_INFINITY,
          max: Number.NEGATIVE_INFINITY,
          first: null,
          last: null,
        })),
        tokens: [],
        latest: event,
        digest: [0, 0],
      };
      open.set(name, bucket);
    }
    this.held++;
    bucket.count++;
    const from = event.source + event.origin;
    bucket.digest[0] = hash(from, bucket.digest[0]);
    bucket.digest[1] = hash(from, ~bucket.digest[1]);
    bucket.tokens.push(event.token);
    bucket.latest = event;
    data.aggregates.forEach((a, i) => {
      if (a.fn === 'count') return;
      const value = renderValue(pathOf(a.field), scope);
      if (value === undefined || value === null) return;
      const v = bucket.values[i]!;
      if (v.n === 0) v.first = value;
      v.last = value;
      v.n++;
      const n = Number(value);
      if (Number.isNaN(n)) return;
      v.sum += n;
      if (n < v.min) v.min = n;
      if (n > v.max) v.max = n;
    });
    if ((data.by === 'count' && bucket.count >= data.count) || this.held > MAX_HELD) {
      const closed = this.closeWindow(node, name);
      return waiting && closed ? Promise.all([waiting, closed]).then(() => {}) : (waiting ?? closed);
    }
    return waiting;
  }

  private closeWindow(node: NodeOf<'window'>, name: string): Promise<void> | undefined {
    const open = this.windows.get(node.id)!;
    const bucket = open.get(name)!;
    open.delete(name);
    this.held -= bucket.count;
    // What went in may have come from the dead letters. What comes out is something new.
    const { dead: _dead, ...latest } = bucket.latest;
    const value = (i: number, fn: string) => {
      const v = bucket.values[i]!;
      if (fn === 'count') return bucket.count;
      if (v.n === 0) return null;
      if (fn === 'sum') return v.sum;
      if (fn === 'avg') return v.sum / v.n;
      if (fn === 'min') return Number.isFinite(v.min) ? v.min : null;
      if (fn === 'max') return Number.isFinite(v.max) ? v.max : null;
      return fn === 'first' ? v.first : v.last;
    };
    const payload: Record<string, unknown> = {
      key: bucket.key,
      from: new Date(bucket.from).toISOString(),
      to: new Date().toISOString(),
    };
    node.data.aggregates.forEach((a, i) => {
      payload[a.as] = value(i, a.fn);
    });
    return this.pass(
      {
        ...latest,
        payload,
        key: toText(bucket.key),
        headers: {},
        origin: `${latest.origin}+${bucket.count}.${bucket.digest.map((d) => d.toString(36)).join('')}`,
        token: new GroupToken(bucket.tokens),
      },
      node.id,
      'out',
    );
  }
  private async closeWindows(all: boolean): Promise<void> {
    const waiting: Promise<void>[] = [];
    for (const [id, open] of this.windows) {
      const node = this.index.nodes.get(id) as NodeOf<'window'>;
      if (!all && node.data.by === 'count') continue;
      for (const [name, bucket] of [...open])
        if (all || Date.now() - bucket.from >= node.data.ms) {
          const w = this.closeWindow(node, name);
          if (w) waiting.push(w);
        }
    }
    await Promise.all(waiting);
  }
  private closeDue() {
    if (this.closing || this.held === 0) return;
    this.closing = this.closeWindows(false)
      .catch((e) => this.fail(e as Error))
      .finally(() => {
        this.closing = null;
      });
  }

  // ---- outputs -----------------------------------------------------------------------------

  private async addSink(node: NodeOf<'sink'>) {
    const spec = this.job.endpoints[node.id]!;
    const adapter = await this.adapters(spec);
    const sink = new Sink({
      node,
      spec,
      adapter,
      codec: adapter.manifest.payload === 'bytes' ? createCodec(spec.channel.codec, spec.schemas) : null,
      queueSize: this.job.pipeline.queueSize,
      signal: this.controller.signal,
      scope: (e) => this.scope(e),
      delivered: (event, now) => this.delivered(event, now),
      bury: (event, error, attempts) => this.bury(node.id, event, error, attempts),
      retried: (n) => {
        this.counters.retries += n;
      },
      reconnected: () => {
        this.counters.reconnects++;
      },
      trouble: (reason, away) => this.trouble(node.id, reason, away),
      trace: (m) => this.trace(m),
    });
    this.sinks.set(node.id, sink);
    this.outputs.set(node.id, sink);
  }

  private delivered(event: StreamEvent, now: number) {
    this.counters.delivered++;
    // One that comes back from the dead letters says nothing about how fast the stream is.
    if (!event.dead) this.latency.record(now - event.ts);
    event.token.done();
  }

  /** Starts workflows with whole batches, as fast as they are accepted and no faster. */
  private trigger(node: NodeOf<'trigger'>): Output {
    const { data } = node;
    const queue = new BoundedQueue<StreamEvent>(Math.max(this.job.pipeline.queueSize, data.batchSize));
    const { signal } = this.controller;
    // The same events make the same run, also after a crash. Other events, or the same ones when
    // somebody goes back in time, make another one.
    const requestKey = (events: StreamEvent[]) =>
      createHash('sha256')
        .update(JSON.stringify([this.job.pipeline.id, node.id, this.epoch, events.map((e) => [e.source, e.origin])]))
        .digest('hex');
    const work = async () => {
      for (;;) {
        const events = await queue.take(data.batchSize, data.lingerMs);
        if (events.length === 0) return;
        const [first] = events;
        const key = requestKey(events);
        let wait = RECONNECT_MIN;
        for (;;) {
          try {
            await this.link.startWorkflows(
              [
                {
                  workflowId: data.workflowId,
                  input: {
                    events: events.map((e) => ({
                      payload: e.payload,
                      headers: e.headers,
                      address: e.address,
                      key: e.key,
                      ts: e.ts,
                      correlationId: e.correlationId,
                    })),
                    count: events.length,
                    // The common case of one event per run reads naturally.
                    payload: first!.payload,
                  },
                  correlationId: first!.correlationId,
                  requestKey: key,
                },
              ],
              signal,
            );
            this.trouble(node.id, null);
            break;
          } catch (e) {
            signal.throwIfAborted();
            this.trouble(node.id, (e as Error).message);
            await pause(wait);
            wait = Math.min(wait * 2, RECONNECT_MAX);
          }
        }
        const now = wallClock();
        for (const e of events) this.delivered(e, now);
      }
    };
    return {
      offer: (e) => queue.put(e),
      start: () => Array.from({ length: data.maxPending }, work),
      close: async () => queue.close(),
      get size() {
        return queue.size;
      },
      get peak() {
        return queue.peak;
      },
      limit: queue.limit,
    };
  }

  // ---- dead letters ------------------------------------------------------------------------

  private async bury(nodeId: string, event: StreamEvent, error: string, attempts: number): Promise<void> {
    const text = this.masker.text(error).slice(0, 2000);
    const node = this.index.nodes.get(nodeId);
    if (node?.kind === 'sink' && node.data.onExhausted === 'stop' && !event.dead)
      throw new Error(`${node.label || 'Output'}: ${text}`);
    const kept: KeptEvent = {
      payload: event.payload,
      headers: maskHeaders(event.headers),
      address: event.address,
      key: event.key,
      ts: event.ts,
      correlationId: event.correlationId,
      origin: event.origin,
      source: event.source,
    };
    let json = JSON.stringify(kept);
    if (json.length > MAX_KEPT) json = JSON.stringify({ ...kept, payload: null, tooLarge: json.length });
    if (event.dead && !event.dead.failed) {
      // The same letter, now at the step where it ended this time.
      event.dead.failed = true;
      this.errors.add(text, nodeId);
      this.store.buryAgain(event.dead.id, { nodeId, error: text, attempts, event: json });
      event.token.done();
      return;
    }
    if (this.buried >= this.job.pipeline.dlqSize) this.buried = this.store.deadCount();
    if (this.buried >= this.job.pipeline.dlqSize)
      throw new Error(`The dead letters are full (${this.job.pipeline.dlqSize}). Look at them before going on.`);
    this.store.bury({ nodeId, error: text, attempts, origin: event.origin, event: json });
    this.buried++;
    this.errors.add(text, nodeId);
    this.counters.dead++;
    event.token.done();
  }

  private async retryDead(): Promise<void> {
    // One round after the other, or a slow output would let them pile up in memory.
    if (this.state !== 'running' || this.retrying) return;
    let letters: DeadLetter[];
    try {
      letters = this.store.takeRetries(200);
    } catch {
      return;
    }
    if (letters.length === 0) return;
    this.retrying = true;
    try {
      await this.sendAgain(letters);
    } catch (e) {
      this.fail(e as Error);
    } finally {
      this.retrying = false;
    }
  }
  private async sendAgain(letters: DeadLetter[]): Promise<void> {
    for (const d of letters) {
      const node = this.index.nodes.get(d.nodeId);
      if (!node) {
        this.store.buryAgain(d.id, { error: 'The step does not exist any more', attempts: 0 });
        continue;
      }
      const { tooLarge, ...kept } = JSON.parse(d.event) as KeptEvent & { tooLarge?: number };
      if (tooLarge !== undefined) {
        this.store.buryAgain(d.id, { error: 'It was too large to be kept, so it cannot be sent again', attempts: 0 });
        continue;
      }
      this.counters.retries++;
      let open = 1;
      const dead = { id: d.id, failed: false };
      const event: StreamEvent = {
        ...kept,
        source: kept.source ?? '',
        token: {
          hold: () => {
            open++;
          },
          done: () => {
            if (--open === 0 && !dead.failed) this.store.resolveDead(d.id);
          },
        },
        traced: true,
        dead,
      };
      // Behind the step that failed when it was a source: that one has nothing left to do.
      await (node.kind === 'source' ? this.pass(event, node.id, 'out') : this.step(event, node));
    }
  }

  // ---- positions, figures, traces ------------------------------------------------------------

  private commit(): Promise<void> {
    this.committing ??= (async () => {
      try {
        if (this.seenNew.length > 0) {
          const items = this.seenNew;
          this.seenNew = [];
          const keep = new Map<string, number>();
          for (const [id, keys] of this.seen) {
            const [oldest] = keys.values();
            if (oldest !== undefined && oldest > 0) keep.set(id, oldest);
          }
          this.store.saveSeen(items, keep);
        }
        for (const input of this.inputs) {
          const positions = input.progress.take();
          if (Object.keys(positions).length === 0) continue;
          try {
            if (!input.source) throw new Error('not connected');
            await input.source.commit(positions);
          } catch {
            // Saved with the next attempt. Until then a crash would only repeat, not lose.
            input.progress.restore(positions);
          }
        }
      } catch (e) {
        this.fail(e as Error);
      }
    })().finally(() => {
      this.committing = null;
    });
    return this.committing;
  }

  private report() {
    const elu = performance.eventLoopUtilization(this.busy);
    this.busy = performance.eventLoopUtilization();
    // Errors first: what is away from now on is part of the figures.
    const errors = this.errors.take();
    if (errors.length > 0) this.link.errors(errors);
    this.link.stats(this.snapshot(this.latency.drain(), elu.utilization));
    for (const i of this.inputs)
      i.source?.lag().then(
        (lag) => {
          i.lag = lag;
        },
        () => {},
      );
  }
  private snapshot(latency: HistogramData, busy: number): StreamStats {
    return {
      worker: this.job.worker,
      state: this.state,
      reason: this.reason,
      away: [...this.away],
      counters: { ...this.counters },
      queues: Object.fromEntries(
        [...this.outputs].map(([id, o]) => [id, { size: o.size, peak: o.peak, limit: o.limit }]),
      ),
      inFlight: this.inputs.reduce((n, i) => n + i.progress.open, 0),
      lag: Object.assign({}, ...this.inputs.map((i) => i.lag)),
      latency,
      busy,
      heapMb: process.memoryUsage().heapUsed / 1024 / 1024,
    };
  }

  private traceIn(node: NodeOf<'source'>, e: StreamEvent, r: SourceRecord, status: string, faults: string[]) {
    const { channel } = this.job.endpoints[node.id]!;
    this.trace({
      runId: '',
      correlationId: e.correlationId,
      systemId: channel.systemId,
      channelId: channel.id,
      protocol: channel.protocol,
      side: 'peer',
      direction: 'in',
      phase: 'message',
      operation: 'message',
      address: r.address,
      status,
      headers: maskHeaders(e.headers),
      payload: e.payload,
      size: 0,
      ts: wallClock(),
      durationMs: 0,
      error: '',
      faults,
    });
  }
  private trace(m: TraceMessage) {
    // A flood of failures must not fill the memory of the app with their descriptions.
    if (this.traces.length >= MAX_TRACES) return;
    m.error = this.masker.text(m.error);
    m.payload = this.masker.value(m.payload);
    this.traces.push(m);
  }
  private flushTraces() {
    if (this.traces.length === 0) return;
    const messages = this.traces;
    this.traces = [];
    this.link.trace(messages);
  }

  /** Waits until everything that is there now is processed. The stream keeps running. */
  async idle(timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const lags = await Promise.all(this.inputs.map((i) => i.source?.lag().catch(() => null) ?? null));
      const open = this.inputs.reduce((n, i) => n + i.progress.open, 0);
      const left = lags.reduce((n, l) => n + (l ? Object.values(l).reduce((a, x) => a + x, 0) : 1), 0);
      if (left === 0 && open === 0) return true;
      if (open === 0) await this.commit();
      if (Date.now() > until || this.controller.signal.aborted) return false;
      await pause(50);
    }
  }
  now(): StreamStats {
    return this.snapshot(new Histogram().drain(), 0);
  }

  // ---- faults ------------------------------------------------------------------------------

  inject({ nodeId, spec }: StreamFault): void {
    const sink = this.sinks.get(nodeId);
    if (sink) {
      sink.inject(spec);
      return;
    }
    const input = this.inputs.find((i) => i.node.id === nodeId);
    if (!input) throw new Error('Only sources and outputs can be disturbed');
    this.disturb(input, spec);
  }
  private disturb(input: Input, spec: FaultSpec | null) {
    if (spec === null) {
      input.faults.clear();
      input.downUntil = 0;
    } else if (spec.kind === 'disconnect') {
      input.downUntil = Date.now() + spec.ms;
      input.broken ??= 'fault: disconnect';
    } else input.faults.inject(spec);
  }
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
