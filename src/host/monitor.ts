import { performance } from 'node:perf_hooks';
import type { MetricPoint, MonitorSnapshot, ProcessView } from '../shared/ipc.ts';
import type { HostContext } from './context.ts';

const TICK_MS = 1000;
/** Curves are kept in full for ten minutes and as averages of ten seconds after that. */
const RECENT = 600;
const STORE_EVERY = 10;

export interface MonitorSources {
  scenarios(): { active: number; waiting: number };
  workflows(): Omit<MonitorSnapshot['workflows'], 'perSecond'>;
  streams(): MonitorSnapshot['streams'];
  lines(): MonitorSnapshot['lines'];
  loads(): MonitorSnapshot['loads'];
  endpoints(): number;
  tick(): void;
}

/** Looks at everything once a second, tells the UI, and keeps curves. */
export class Monitor {
  private readonly ctx: HostContext;
  private readonly sources: MonitorSources;
  private processes: ProcessView[] = [];
  private readonly recent = new Map<string, MetricPoint[]>();
  private pending = new Map<string, MetricPoint[]>();
  private timer: NodeJS.Timeout | null = null;
  private elu = performance.eventLoopUtilization();
  private finished = 0;
  private count = 0;
  private busy = 0;
  current: MonitorSnapshot;

  constructor(ctx: HostContext, sources: MonitorSources) {
    this.ctx = ctx;
    this.sources = sources;
    this.current = this.look(0);
  }
  start() {
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
  }
  /** Main alone can see all processes of the app. */
  setProcesses(processes: ProcessView[]) {
    this.processes = processes;
  }

  private look(perSecond: number): MonitorSnapshot {
    const { sources } = this;
    return {
      ts: Date.now(),
      processes: this.processes,
      engine: { busy: this.busy, heapMb: process.memoryUsage().heapUsed / 1024 / 1024 },
      scenarios: sources.scenarios(),
      workflows: { ...sources.workflows(), perSecond },
      streams: sources.streams(),
      lines: sources.lines(),
      loads: sources.loads(),
      endpoints: sources.endpoints(),
      errors: this.ctx.errors.lately,
    };
  }

  /** As it is at this moment. */
  now(): MonitorSnapshot {
    return this.look(this.current.workflows.perSecond);
  }

  private tick() {
    this.sources.tick();
    this.ctx.errors.tick();
    this.busy = performance.eventLoopUtilization(this.elu).utilization;
    this.elu = performance.eventLoopUtilization();
    const w = this.sources.workflows();
    const finished = w.passed + w.failed;
    const s = this.look(finished - this.finished);
    this.finished = finished;
    this.current = s;
    this.ctx.emit('monitor', s);

    const { ts } = s;
    this.keep('app', {
      ts,
      cpu: s.processes.reduce((n, p) => n + p.cpu, 0),
      memoryMb: s.processes.reduce((n, p) => n + p.memoryMb, 0),
      busy: s.engine.busy,
      workflows: s.workflows.active,
      workflowsWaiting: s.workflows.waiting,
      workflowsPerSecond: s.workflows.perSecond,
      eventsPerSecond: s.streams.reduce((n, x) => n + x.perSecond, 0),
    });
    for (const x of s.streams)
      this.keep(`pipeline:${x.pipelineId}`, {
        ts,
        perSecond: x.perSecond,
        readPerSecond: x.readPerSecond,
        lag: x.lag,
        queue: Object.values(x.queues).reduce((n, q) => n + q.size, 0),
        inFlight: x.inFlight,
        p95: x.p95,
        p99: x.p99,
        dead: x.counters.dead,
        busy: x.busy,
        heapMb: x.heapMb,
      });
    for (const x of s.loads)
      this.keep(`load:${x.runId}`, {
        ts,
        perSecond: x.perSecond,
        p95: x.recentP95,
        p99: x.recentP99,
        inFlight: x.figures.inFlight,
        failed: x.figures.failed,
        lost: x.figures.lost,
      });
    for (const x of s.lines)
      this.keep(`line:${x.lineId}`, {
        ts,
        finished: x.finished,
        inside: x.inside,
        rejected: x.rejected,
        down: x.stations.filter((st) => st.state === 'down').length,
        sent: x.sent,
      });
    if (++this.count % STORE_EVERY === 0) this.store();
  }

  private keep(subject: string, point: MetricPoint) {
    const list = this.recent.get(subject) ?? [];
    list.push(point);
    if (list.length > RECENT) list.shift();
    this.recent.set(subject, list);
    const waiting = this.pending.get(subject);
    if (waiting) waiting.push(point);
    else this.pending.set(subject, [point]);
  }
  private store() {
    const items = [...this.pending].map(([subject, points]) => {
      const { ts, ...data } = average(points);
      return { subject, ts, data };
    });
    this.pending = new Map();
    // Curves of things that ended a while ago are read from the disk.
    const old = Date.now() - 60_000;
    for (const [subject, list] of this.recent) if (list.at(-1)!.ts < old) this.recent.delete(subject);
    if (items.length > 0) this.ctx.storage.addMetrics(items).catch(() => {});
  }

  async history(subject: string, since: number): Promise<MetricPoint[]> {
    const recent = this.recent.get(subject) ?? [];
    const from = recent[0]?.ts ?? Number.POSITIVE_INFINITY;
    if (since >= from) return recent.filter((p) => p.ts >= since);
    const stored = (await this.ctx.storage.metrics(subject, since)) as { ts: number; data: Record<string, number> }[];
    return [...stored.filter((p) => p.ts < from).map((p) => ({ ...p.data, ts: p.ts })), ...recent];
  }
}

function average(points: MetricPoint[]): MetricPoint {
  const out: MetricPoint = { ts: points.at(-1)!.ts };
  for (const key of Object.keys(points[0]!))
    if (key !== 'ts') out[key] = points.reduce((n, p) => n + (p[key] ?? 0), 0) / points.length;
  return out;
}
