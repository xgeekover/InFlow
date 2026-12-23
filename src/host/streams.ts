import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { channelsOf, validatePipeline } from '../core/graph.ts';
import { Histogram } from '../core/histogram.ts';
import type { ErrorCount } from '../core/tally.ts';
import type { PipelineRequest } from '../engine/services.ts';
import type { DeadLetterRow, StreamStatus } from '../shared/ipc.ts';
import type { FaultSpec, LatencySummary, Pipeline, TraceMessage } from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import { StreamStore } from '../stream/store.ts';
import { NO_COUNTS, type PipelineJob, type StreamCounters, type StreamStats } from '../stream/types.ts';
import type { HostContext } from './context.ts';
import { type DataLink, DataRun, NO_LATENCY } from './jobs.ts';
import type { StartRequest } from './workflows.ts';

interface Active {
  pipeline: Pipeline;
  run: DataRun;
  state: StreamStatus['state'];
  reason: string;
  restarts: number;
  workers: Map<number, StreamStats>;
  /** Counted by Workers that do not exist any more. */
  before: StreamCounters;
  total: Histogram;
  recent: Histogram;
  lately: LatencySummary;
  perSecond: number;
  readPerSecond: number;
  last: { at: number; delivered: number; read: number };
  peak: number;
  ending: boolean;
  /** Steps whose other side is or was away: for which Workers, and when that was last so. */
  away: Map<string, { workers: Set<number>; ts: number }>;
}
/** The same outage ends and begins at slightly different times for each Worker. */
const SAME_OUTAGE_MS = 5000;

const idOf = (pipelineId: string) => `pipeline:${pipelineId}`;
const RETRY_MS = 5000;

function sum(a: StreamCounters, b: StreamCounters): StreamCounters {
  const out = { ...a };
  for (const k of Object.keys(out) as (keyof StreamCounters)[]) out[k] += b[k];
  return out;
}

/** Event streams: started by hand, with the app, or by a test. */
export class Streams {
  private readonly ctx: HostContext;
  private readonly data: DataLink;
  private readonly startWorkflows: (requests: StartRequest[], signal: AbortSignal) => Promise<void>;
  private readonly active = new Map<string, Active>();
  /** Streams that belong to the app and keep trying until they can start. */
  private readonly wanted = new Map<string, NodeJS.Timeout | null>();
  private readonly starting = new Set<string>();
  private stopping = false;

  constructor(
    ctx: HostContext,
    data: DataLink,
    startWorkflows: (requests: StartRequest[], signal: AbortSignal) => Promise<void>,
  ) {
    this.ctx = ctx;
    this.data = data;
    this.startWorkflows = startWorkflows;
  }

  private file(pipelineId: string): string {
    const dir = join(this.ctx.dataDir, 'streams');
    mkdirSync(dir, { recursive: true });
    // IDs may come from an imported file, and a file name must not lead anywhere else.
    const safe = pipelineId.replace(/[^\w-]/g, '_');
    // Two that differ only in what is not allowed there must not share a file.
    const mark = safe === pipelineId ? '' : `-${createHash('sha256').update(pipelineId).digest('hex').slice(0, 12)}`;
    return join(dir, `${safe}${mark}.db`);
  }
  /** Stops a stream that does not exist any more, and removes what it kept. */
  async remove(pipelineId: string): Promise<void> {
    this.unwant(pipelineId);
    // It may be on its way up or down, and its file is in use until that is over.
    const over = () => !this.active.has(pipelineId) && !this.starting.has(pipelineId);
    for (const limit = Date.now() + 30_000; !over() && Date.now() < limit; ) {
      await this.stop(pipelineId, 'stop', 3000);
      if (!over()) await new Promise((r) => setTimeout(r, 50));
    }
    if (!over()) throw new AppError('busy', 'The stream does not stop. Try again in a moment.');
    const file = this.file(pipelineId);
    for (const end of ['', '-wal', '-shm']) rmSync(`${file}${end}`, { force: true });
  }

  // ---- start and stop ----------------------------------------------------------------------

  async autoStart(): Promise<void> {
    for (const p of (await this.ctx.storage.list('pipelines')) as Pipeline[])
      if (p.autoStart) {
        this.wanted.set(p.id, null);
        void this.keepTrying(p.id);
      }
  }
  private async keepTrying(pipelineId: string) {
    if (this.stopping || !this.wanted.has(pipelineId) || this.active.has(pipelineId)) return;
    try {
      await this.start(pipelineId, { origin: 'app' });
    } catch (e) {
      this.ctx.emit('pipeline.problem', { pipelineId, error: (e as Error).message });
      if ((e as AppError).code === 'notFound' || !this.wanted.has(pipelineId)) return;
      const timer = setTimeout(() => void this.keepTrying(pipelineId), RETRY_MS);
      timer.unref();
      this.wanted.set(pipelineId, timer);
    }
  }
  private unwant(pipelineId: string) {
    const timer = this.wanted.get(pipelineId);
    if (timer) clearTimeout(timer);
    this.wanted.delete(pipelineId);
  }

  async start(
    pipelineId: string,
    options: { origin: string; sinceTs?: number | null; environmentId?: string },
  ): Promise<{ runId: string }> {
    const { ctx } = this;
    if (this.active.has(pipelineId) || this.starting.has(pipelineId))
      throw new AppError('busy', 'The stream is running already');
    if (this.active.size + this.starting.size >= ctx.limits.pipelines)
      throw new AppError('tooMany', `Only ${ctx.limits.pipelines} streams may run at the same time`);
    this.starting.add(pipelineId);
    try {
      return await this.launch(await ctx.find('pipelines', pipelineId), options);
    } finally {
      this.starting.delete(pipelineId);
    }
  }

  private async launch(
    saved: Pipeline,
    options: { origin: string; sinceTs?: number | null; environmentId?: string },
  ): Promise<{ runId: string }> {
    const { ctx } = this;
    // A test decides what is real; on its own the stream uses the environment it was saved with.
    const pipeline = options.environmentId ? { ...saved, environmentId: options.environmentId } : saved;
    const environment = await ctx.environment(pipeline.environmentId);
    const issues = validatePipeline(pipeline, await ctx.definitions(), environment, ctx.manifests, {
      workflow: new Set((await ctx.storage.list('workflows')).map((w) => w.id)),
    }).filter((i) => i.severity === 'error');
    if (issues.length > 0)
      throw new AppError('invalidPipeline', 'The stream has problems that must be fixed first', issues);

    const run = await DataRun.open(
      ctx,
      'pipeline',
      pipeline,
      pipeline.environmentId,
      options.origin,
      channelsOf(pipeline),
    );
    const active: Active = {
      pipeline,
      run,
      state: 'starting',
      reason: '',
      restarts: 0,
      workers: new Map(),
      before: NO_COUNTS,
      total: new Histogram(),
      recent: new Histogram(),
      lately: NO_LATENCY,
      perSecond: 0,
      readPerSecond: 0,
      last: { at: Date.now(), delivered: 0, read: 0 },
      peak: 0,
      ending: false,
      away: new Map(),
    };
    this.active.set(pipeline.id, active);
    try {
      const endpoints: PipelineJob['endpoints'] = {};
      for (const n of pipeline.graph.nodes) {
        if (n.kind !== 'source' && n.kind !== 'sink') continue;
        const channel = run.channel(n.data.channelId);
        const listen = n.kind === 'source' && n.data.listen;
        if (!listen) await run.simulate(channel);
        endpoints[n.id] = await run.connection(channel, listen);
      }
      const job = (worker: number): PipelineJob => ({
        runId: run.runId,
        pipeline,
        endpoints,
        env: run.environment.variables,
        mappings: run.defs.mappings,
        store: this.file(pipeline.id),
        worker,
        sinceTs: worker === 0 ? (options.sinceTs ?? null) : null,
      });
      await this.data.start({
        id: idOf(pipeline.id),
        type: 'pipeline',
        parts: Array.from({ length: pipeline.workers }, (_, i) => job(i)),
        memoryMb: pipeline.memoryMb,
        restart: true,
      });
    } catch (e) {
      this.active.delete(pipeline.id);
      run.failed((e as Error).message);
      await run.close('failed', (e as Error).message, {});
      throw e instanceof AppError ? e : new AppError('startFailed', (e as Error).message);
    }
    active.state = 'running';
    return { runId: run.runId };
  }

  async stop(
    pipelineId: string,
    mode: 'stop' | 'drain',
    timeoutMs = mode === 'drain' ? 60_000 : 10_000,
  ): Promise<{ complete: boolean }> {
    this.unwant(pipelineId);
    const active = this.active.get(pipelineId);
    if (!active || active.ending) return { complete: true };
    active.ending = true;
    active.state = 'draining';
    const results = (await this.data
      .stop(idOf(pipelineId), { mode, timeoutMs }, timeoutMs)
      .catch(() => [{ complete: false }])) as { complete: boolean }[];
    const complete = results.every((r) => r.complete);
    await this.end(pipelineId, active, 'passed', '');
    return { complete };
  }
  private async end(pipelineId: string, active: Active, status: 'passed' | 'failed', error: string) {
    if (this.active.get(pipelineId) !== active) return;
    this.active.delete(pipelineId);
    await active.run.close(status, error, this.figures(active), active.total.summary());
  }
  async stopAll(): Promise<void> {
    this.stopping = true;
    await Promise.all([...this.active.keys()].map((id) => this.stop(id, 'stop', 5000)));
  }

  // ---- reports of the Workers --------------------------------------------------------------

  report(pipelineId: string, name: string, data: unknown) {
    const active = this.active.get(pipelineId);
    if (!active) return;
    if (name === 'stats') this.take(active, data as StreamStats);
    else if (name === 'trace') active.run.record(data as TraceMessage[]);
    else if (name === 'errors') {
      const { worker, errors } = data as { worker: number; errors: ErrorCount[] };
      const steps = new Map(active.pipeline.graph.nodes.map((n) => [n.id, n.label || n.kind]));
      for (const e of errors)
        if (!e.outage || this.begins(active, e.nodeId, worker))
          active.run.failed(e.text, steps.get(e.nodeId) ?? '', e.count);
    } else if (name === 'failed' && !active.ending) {
      active.ending = true;
      active.state = 'failed';
      active.reason = data as string;
      active.run.failed(active.reason);
      this.unwant(pipelineId);
      // The rest is finished as far as possible, and the position stays before the event that failed.
      void this.data
        .stop(idOf(pipelineId), { mode: 'stop', timeoutMs: 2000 }, 2000)
        .catch(() => {})
        .then(() => this.end(pipelineId, active, 'failed', data as string));
    }
  }
  /** Whether this is a new outage, and not one that another Worker has told of. */
  private begins(active: Active, step: string, worker: number): boolean {
    const known = active.away.get(step);
    const ts = Date.now();
    active.away.set(step, { workers: new Set(known?.workers).add(worker), ts });
    return !known || (known.workers.size === 0 && ts - known.ts > SAME_OUTAGE_MS);
  }
  private take(active: Active, s: StreamStats) {
    for (const [step, a] of active.away)
      if (s.away.includes(step)) a.workers.add(s.worker);
      else if (a.workers.delete(s.worker)) a.ts = Date.now();
    const known = active.workers.get(s.worker);
    // Counting begins at zero again after a crash.
    if (known && s.counters.read < known.counters.read) active.before = sum(active.before, known.counters);
    active.workers.set(s.worker, s);
    active.total.add(s.latency);
    active.recent.add(s.latency);
    for (const q of Object.values(s.queues)) active.peak = Math.max(active.peak, q.peak);
    if (active.ending || active.state === 'restarting') return;
    const worst = [...active.workers.values()].find((w) => w.state !== 'running');
    active.state = worst?.state ?? 'running';
    active.reason = worst?.reason ?? '';
  }
  state(pipelineId: string, state: 'running' | 'restarting' | 'ended', reason: string, restarts: number) {
    const active = this.active.get(pipelineId);
    if (!active || active.ending) return;
    active.restarts = restarts;
    active.state = state === 'restarting' ? 'restarting' : 'running';
    active.reason = reason;
    if (state === 'restarting') {
      // All Workers of a process end together.
      if (this.begins(active, '', 0)) active.run.failed(reason);
      active.away.get('')!.workers.clear();
      for (const w of active.workers.values()) {
        active.before = sum(active.before, w.counters);
        active.workers.set(w.worker, { ...w, counters: NO_COUNTS, inFlight: 0, queues: {} });
      }
    }
  }
  async ask(pipelineId: string, method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    if (method !== 'startWorkflows') throw new Error(`Unknown request: ${method}`);
    await this.startWorkflows(
      (params as Omit<StartRequest, 'origin'>[]).map((r) => ({ ...r, origin: `stream ${pipelineId}` })),
      signal,
    );
    return null;
  }

  // ---- figures -----------------------------------------------------------------------------

  private counters(a: Active): StreamCounters {
    return [...a.workers.values()].reduce((n, w) => sum(n, w.counters), a.before);
  }
  private figures(a: Active): Record<string, number> {
    const c = this.counters(a);
    const l = a.total.summary();
    const seconds = Math.max(0.001, (Date.now() - a.run.startedAt) / 1000);
    return {
      ...c,
      eps: c.delivered / seconds,
      p50: l.p50,
      p95: l.p95,
      p99: l.p99,
      restarts: a.restarts,
      queuePeak: a.peak,
      seconds,
    };
  }
  /** Called once a second. */
  tick() {
    for (const a of this.active.values()) {
      const c = this.counters(a);
      const now = Date.now();
      const seconds = Math.max(0.001, (now - a.last.at) / 1000);
      a.perSecond = Math.max(0, c.delivered - a.last.delivered) / seconds;
      a.readPerSecond = Math.max(0, c.read - a.last.read) / seconds;
      a.lately = a.recent.summary();
      a.recent.drain();
      a.last = { at: now, delivered: c.delivered, read: c.read };
    }
  }
  list(): StreamStatus[] {
    return [...this.active.values()].map((a) => {
      const workers = [...a.workers.values()];
      const lag: Record<string, number> = {};
      for (const w of workers) Object.assign(lag, w.lag);
      const queues: StreamStatus['queues'] = {};
      for (const w of workers)
        for (const [id, q] of Object.entries(w.queues)) {
          const have = queues[id] ?? { size: 0, peak: 0, limit: 0 };
          queues[id] = { size: have.size + q.size, peak: Math.max(have.peak, q.peak), limit: have.limit + q.limit };
        }
      return {
        pipelineId: a.pipeline.id,
        name: a.pipeline.name,
        runId: a.run.runId,
        state: a.state,
        reason: a.run.masker.text(a.reason),
        startedAt: a.run.startedAt,
        restarts: a.restarts,
        counters: this.counters(a),
        perSecond: a.perSecond,
        readPerSecond: a.readPerSecond,
        inFlight: workers.reduce((n, w) => n + w.inFlight, 0),
        lag: Object.values(lag).reduce((n, x) => n + x, 0),
        partitions: Object.keys(lag).length,
        queues,
        p50: a.lately.p50,
        p95: a.lately.p95,
        p99: a.lately.p99,
        busy: Math.max(0, ...workers.map((w) => w.busy)),
        heapMb: workers.reduce((n, w) => n + w.heapMb, 0),
        workers: a.pipeline.workers,
      };
    });
  }

  // ---- for tests ---------------------------------------------------------------------------

  async fault(pipelineId: string, nodeId: string, spec: FaultSpec | null): Promise<void> {
    if (!this.active.has(pipelineId)) throw new AppError('notRunning', 'The stream is not running');
    await this.data.call(idOf(pipelineId), 'fault', { nodeId, spec });
  }

  /** What a step of a test asks for. Answers with the figures of the stream afterwards. */
  async serve(r: PipelineRequest, runId: string, environmentId: string): Promise<Record<string, unknown>> {
    const { pipelineId } = r;
    if (r.action === 'start') {
      await this.start(pipelineId, { origin: `run ${runId}`, environmentId });
      return this.fresh(pipelineId);
    }
    const active = this.active.get(pipelineId);
    if (!active) throw new Error('The stream is not running');
    switch (r.action) {
      case 'stop': {
        const { complete } = await this.stop(pipelineId, 'stop', r.timeoutMs);
        return { ...this.figures(active), complete };
      }
      case 'drain': {
        const done = (await this.data.call(idOf(pipelineId), 'idle', { timeoutMs: r.timeoutMs })) as boolean[];
        const figures = await this.fresh(pipelineId);
        if (!done.every(Boolean))
          throw new Error(
            `After ${r.timeoutMs} ms the stream still has ${figures.lag} waiting and ${figures.inFlight} on their way`,
          );
        return figures;
      }
      case 'crash': {
        const before = active.restarts;
        await this.data.crash(idOf(pipelineId));
        const until = Date.now() + r.timeoutMs;
        while (active.restarts < before + active.pipeline.workers || active.state !== 'running') {
          if (Date.now() > until) throw new Error('The stream did not come back in time');
          await new Promise((x) => setTimeout(x, 50));
        }
        return this.fresh(pipelineId);
      }
      case 'fault':
        await this.fault(pipelineId, r.targetNodeId, r.spec);
        return this.fresh(pipelineId);
      case 'clear':
        for (const n of active.pipeline.graph.nodes)
          if ((n.kind === 'source' || n.kind === 'sink') && (!r.targetNodeId || n.id === r.targetNodeId))
            await this.fault(pipelineId, n.id, null);
        return this.fresh(pipelineId);
      default:
        return this.fresh(pipelineId);
    }
  }
  private async fresh(pipelineId: string): Promise<Record<string, unknown>> {
    const active = this.active.get(pipelineId)!;
    for (const s of (await this.data.call(idOf(pipelineId), 'stats').catch(() => [])) as StreamStats[]) {
      const { latency: _, ...rest } = s;
      active.workers.set(s.worker, { ...rest, latency: { buckets: [], count: 0, sum: 0, max: 0 } });
    }
    const status = this.list().find((s) => s.pipelineId === pipelineId)!;
    return { ...this.figures(active), state: status.state, lag: status.lag, inFlight: status.inFlight };
  }
  /** Ends what a test run started and left behind. */
  async release(runId: string): Promise<void> {
    for (const [id, a] of [...this.active])
      if (a.run.origin === `run ${runId}`) await this.stop(id, 'stop', 3000).catch(() => {});
  }

  // ---- dead letters ------------------------------------------------------------------------

  private letters<T>(pipelineId: string, empty: T, work: (store: StreamStore) => T): T {
    const file = this.file(pipelineId);
    if (!existsSync(file)) return empty;
    const store = new StreamStore(file);
    try {
      return work(store);
    } finally {
      store.close();
    }
  }
  dead(pipelineId: string, limit: number, offset: number, text: string): { total: number; items: DeadLetterRow[] } {
    const { masker } = this.ctx.pool;
    return this.letters(pipelineId, { total: 0, items: [] as DeadLetterRow[] }, (s) => {
      const { total, items } = s.dead(limit, offset, text);
      return {
        total,
        items: items.map(({ event, ...d }) => {
          const e = JSON.parse(event) as Record<string, unknown>;
          return {
            ...d,
            error: masker.text(d.error),
            payload: masker.value(e.payload),
            headers: masker.headers((e.headers as Record<string, string>) ?? {}),
            address: masker.text(String(e.address ?? '')),
            correlationId: masker.text(String(e.correlationId ?? '')),
            eventTs: Number(e.ts ?? 0),
          };
        }),
      };
    });
  }
  /** Takes effect at once when the stream runs, otherwise when it is started. */
  retryDead(pipelineId: string, ids: number[] | null): number {
    return this.letters(pipelineId, 0, (s) => s.requestRetry(ids));
  }
  removeDead(pipelineId: string, ids: number[] | null): number {
    return this.letters(pipelineId, 0, (s) => s.removeDead(ids));
  }
}
