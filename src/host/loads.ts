import { Histogram, type HistogramData } from '../core/histogram.ts';
import type { ErrorCount } from '../core/tally.ts';
import type { WorkflowOutcome } from '../engine/services.ts';
import { type Arrived, FarEnd, judge, type LoadCounters, type LoadFigures } from '../load/generator.ts';
import type { LoadStatus } from '../shared/ipc.ts';
import type { LatencySummary, LoadTest } from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import type { HostContext } from './context.ts';
import { type DataLink, DataRun, NO_LATENCY } from './jobs.ts';
import type { LoadPart } from './workers/load-worker.ts';

type WorkerStats = LoadCounters & { latency: HistogramData; errors: [string, number][]; worker: number };
interface Active {
  test: LoadTest;
  run: DataRun;
  workers: Map<number, WorkerStats>;
  latency: Histogram;
  recent: Histogram;
  lately: LatencySummary;
  far: Arrived | null;
  farLatency: Histogram;
  /** The far end when it is a simulated server of this app. */
  own: FarEnd | null;
  behindMs: number;
  peakInFlight: number;
  left: number;
  perSecond: number;
  peakRate: number;
  last: { at: number; ok: number };
  begunAt: number;
  endedAt: number;
  error: string;
  done: Promise<LoadFigures>;
  finish(): void;
  ending: boolean;
}
const idOf = (id: string) => `load:${id}`;
const MEMORY_MB = 1024;

/** Load tests: many messages or many workflow runs, at a rate that does not wait for the answers. */
export class Loads {
  private readonly ctx: HostContext;
  private readonly data: DataLink;
  private readonly runWorkflow: (
    id: string,
    input: Record<string, unknown>,
    origin: string,
  ) => Promise<WorkflowOutcome>;
  private readonly active = new Map<string, Active>();
  private readonly starting = new Set<string>();

  constructor(
    ctx: HostContext,
    data: DataLink,
    runWorkflow: (id: string, input: Record<string, unknown>, origin: string) => Promise<WorkflowOutcome>,
  ) {
    this.ctx = ctx;
    this.data = data;
    this.runWorkflow = runWorkflow;
  }

  async start(
    id: string,
    environmentId: string | null,
    origin: string,
  ): Promise<{ runId: string; done: Promise<LoadFigures> }> {
    if (this.active.has(id) || this.starting.has(id)) throw new AppError('busy', 'The load test is running already');
    this.starting.add(id);
    try {
      return await this.launch(await this.ctx.find('loadTests', id), environmentId, origin);
    } finally {
      this.starting.delete(id);
    }
  }

  private async launch(test: LoadTest, environmentId: string | null, origin: string) {
    const { ctx } = this;
    if (test.target === 'channel' && (!test.channelId || !test.operation))
      throw new AppError('invalidLoad', 'Choose a channel and an operation first');
    if (test.target === 'workflow' && !test.workflowId) throw new AppError('invalidLoad', 'Choose a workflow first');
    const channels = new Set([test.channelId, test.measure?.channelId].filter((c): c is string => Boolean(c)));
    const run = await DataRun.open(ctx, 'load', test, environmentId, origin, channels);
    let finish!: () => void;
    let settle!: (f: LoadFigures) => void;
    const over = new Promise<void>((r) => {
      finish = r;
    });
    const active: Active = {
      test,
      run,
      workers: new Map(),
      latency: new Histogram(),
      recent: new Histogram(),
      lately: NO_LATENCY,
      far: null,
      farLatency: new Histogram(),
      own: null,
      behindMs: 0,
      peakInFlight: 0,
      left: test.workers,
      perSecond: 0,
      peakRate: 0,
      last: { at: Date.now(), ok: 0 },
      begunAt: Date.now(),
      endedAt: 0,
      error: '',
      done: new Promise((r) => {
        settle = r;
      }),
      finish,
      ending: false,
    };
    this.active.set(test.id, active);
    try {
      const parts: LoadPart[] = [];
      if (test.measure) {
        const channel = run.channel(test.measure.channelId);
        const manifest = ctx.manifest(channel.protocol);
        if (run.binding(channel) === 'virtual' && manifest.simulator === 'server') {
          const own = new FarEnd(test.measure);
          active.own = own;
          await run.hold(channel, 'system', (messages) => {
            for (const m of messages)
              if (m.direction === 'in' && m.phase === 'message' && m.status !== 'dropped') own.accept(m.payload, m.ts);
          });
        } else {
          if (!manifest.source)
            throw new AppError('invalidLoad', `${manifest.label} cannot be observed at the far end`);
          await run.simulate(channel);
          parts.push({ role: 'listen', test, endpoint: await run.connection(channel) });
        }
      }
      let endpoint: Extract<LoadPart, { role: 'send' }>['endpoint'] = null;
      if (test.target === 'channel') {
        const channel = run.channel(test.channelId!);
        if (channel.id !== test.measure?.channelId) await run.simulate(channel);
        endpoint = await run.connection(channel);
      }
      for (let worker = 0; worker < test.workers; worker++)
        parts.push({ role: 'send', test, env: run.environment.variables, endpoint, worker });
      await this.data.start({ id: idOf(test.id), type: 'load', parts, memoryMb: MEMORY_MB, restart: false });
      active.begunAt = Date.now();
      active.last.at = active.begunAt;
      await this.data.call(idOf(test.id), 'go');
    } catch (e) {
      this.active.delete(test.id);
      await this.data.stop(idOf(test.id), null, 1000).catch(() => {});
      const cancelled = active.error === 'cancelled';
      if (!cancelled) run.failed((e as Error).message);
      await run.close(cancelled ? 'cancelled' : 'failed', cancelled ? '' : (e as Error).message, {});
      // Somebody may have asked to stop it meanwhile and wait for that.
      settle(this.figures(active));
      throw e instanceof AppError ? e : new AppError('startFailed', (e as Error).message);
    }
    void over.then(async () => {
      active.ending = true;
      active.endedAt = Date.now();
      if (test.measure && !active.error) {
        const total = this.sum(active, 'ok');
        const results = active.own
          ? [await active.own.expect(total)]
          : ((await this.data.call(idOf(test.id), 'expect', total).catch(() => [])) as (Arrived | null)[]);
        const arrived = results.find((r) => r !== null);
        if (arrived) this.arrived(active, arrived);
      }
      await this.data.stop(idOf(test.id), null, 5000).catch(() => {});
      const figures = this.figures(active);
      const broken = active.error ? [active.error] : judge(figures, test);
      this.active.delete(test.id);
      if (active.error !== 'cancelled')
        // Messages that failed are counted one by one, so too many of them is no further error.
        for (const text of active.error
          ? broken
          : judge(figures, { ...test, limits: { ...test.limits, maxErrorRate: 1 } }))
          run.failed(text);
      await run.close(
        broken.length > 0 ? (active.error === 'cancelled' ? 'cancelled' : 'failed') : 'passed',
        broken.join('; '),
        figures as unknown as Record<string, number>,
        active.latency.summary(),
      );
      settle(figures);
    });
    return { runId: run.runId, done: active.done };
  }

  async stop(id: string): Promise<void> {
    const active = this.active.get(id);
    if (!active) return;
    active.error ||= 'cancelled';
    active.finish();
    await active.done;
  }
  async stopAll(): Promise<void> {
    await Promise.all([...this.active.keys()].map((id) => this.stop(id)));
  }

  report(id: string, name: string, data: unknown) {
    const active = this.active.get(id);
    if (!active) return;
    if (name === 'stats') {
      const s = data as WorkerStats;
      active.workers.set(s.worker, s);
      active.latency.add(s.latency);
      active.recent.add(s.latency);
      active.behindMs = Math.max(active.behindMs, s.behindMs);
      active.peakInFlight = Math.max(active.peakInFlight, this.sum(active, 'peakInFlight'));
    } else if (name === 'errors') for (const e of data as ErrorCount[]) active.run.failed(e.text, '', e.count);
    else if (name === 'arrived') this.arrived(active, data as Arrived);
    else if (name === 'sent' && --active.left === 0) active.finish();
  }
  private arrived(active: Active, a: Arrived) {
    active.farLatency.add(a.latency);
    active.far = a;
  }
  state(id: string, state: string, reason: string) {
    const active = this.active.get(id);
    if (!active || state !== 'ended') return;
    active.error ||= reason;
    active.finish();
  }
  async ask(_id: string, method: string, params: unknown): Promise<unknown> {
    if (method !== 'runWorkflow') throw new Error(`Unknown request: ${method}`);
    const { workflowId, input } = params as { workflowId: string; input: Record<string, unknown> };
    const { status, error } = await this.runWorkflow(workflowId, input, `load ${_id}`);
    return { status, error };
  }

  private sum(a: Active, key: keyof LoadCounters): number {
    return [...a.workers.values()].reduce((n, w) => n + w[key], 0);
  }
  private figures(a: Active): LoadFigures {
    const [sent, ok, failed] = [this.sum(a, 'sent'), this.sum(a, 'ok'), this.sum(a, 'failed')];
    const seconds = Math.max(0.001, ((a.endedAt || Date.now()) - a.begunAt) / 1000);
    const l = a.latency.summary();
    const e = a.farLatency.summary();
    return {
      sent,
      ok,
      failed,
      behindMs: a.behindMs,
      inFlight: this.sum(a, 'inFlight'),
      peakInFlight: a.peakInFlight,
      seconds,
      rate: ok / seconds,
      peakRate: Math.max(a.peakRate, ok / seconds),
      p50: l.p50,
      p95: l.p95,
      p99: l.p99,
      max: l.max,
      errorRate: sent > 0 ? failed / sent : 0,
      received: a.far?.unique ?? 0,
      lost: a.far ? Math.max(0, ok - a.far.unique) : 0,
      duplicates: a.far?.duplicates ?? 0,
      e2eP95: e.p95,
      e2eP99: e.p99,
    };
  }
  tick() {
    for (const a of this.active.values()) {
      if (a.own) this.arrived(a, a.own.take());
      const now = Date.now();
      const ok = this.sum(a, 'ok');
      const seconds = Math.max(0.001, (now - a.last.at) / 1000);
      a.perSecond = Math.max(0, ok - a.last.ok) / seconds;
      if (seconds > 0.5) a.peakRate = Math.max(a.peakRate, a.perSecond);
      a.lately = a.recent.summary();
      a.recent.drain();
      a.last = { at: now, ok };
    }
  }
  list(): LoadStatus[] {
    return [...this.active.values()].map((a) => {
      const errors = new Map<string, number>();
      for (const w of a.workers.values()) for (const [t, n] of w.errors) errors.set(t, (errors.get(t) ?? 0) + n);
      return {
        loadTestId: a.test.id,
        name: a.test.name,
        runId: a.run.runId,
        startedAt: a.begunAt,
        durationMs: a.test.stages.reduce((n, s) => n + s.seconds * 1000, 0),
        finishing: a.ending,
        figures: this.figures(a),
        perSecond: a.perSecond,
        recentP95: a.lately.p95,
        recentP99: a.lately.p99,
        errors: [...errors]
          .sort((x, y) => y[1] - x[1])
          .slice(0, 5)
          .map(([text, count]) => ({ text: a.run.masker.text(text).slice(0, 200), count })),
      };
    });
  }

  async serve(id: string, runId: string, environmentId: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    const { done } = await this.start(id, environmentId, `run ${runId}`);
    const cancel = () => void this.stop(id);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const figures = await done;
      const problems = judge(figures, await this.ctx.find('loadTests', id));
      return { ...figures, passed: problems.length === 0, problems };
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
}
