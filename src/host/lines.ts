import type { ErrorCount } from '../core/tally.ts';
import { within } from '../engine/abort.ts';
import type { LineRequest } from '../engine/services.ts';
import type { ExecuteRequest } from '../engine/types.ts';
import type { LineStatus } from '../shared/ipc.ts';
import type { Line, TraceMessage } from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import type { LineSnapshot } from '../sim/line.ts';
import type { HostContext } from './context.ts';
import type { Lease } from './endpoint-pool.ts';
import { type DataLink, DataRun } from './jobs.ts';
import type { LineJob, LineMessage, LineSend } from './workers/line-worker.ts';

type Figures = LineSnapshot & { sent: number; failed: number; late: number; lastError: string; waiting: number };
interface Active {
  line: Line;
  run: DataRun;
  origin: string;
  figures: Figures;
  leases: Map<string, Lease>;
  /** Items sent of late. What a simulated system gets is ours when it is about one of them. */
  known: Set<string>;
  ending: Promise<void> | null;
  finished: boolean;
  skipped: number;
}
const NOTHING: Figures = {
  at: 0,
  created: 0,
  finished: 0,
  rejected: 0,
  inside: 0,
  avgLeadMs: 0,
  stations: [],
  sent: 0,
  failed: 0,
  late: 0,
  lastError: '',
  waiting: 0,
};
const idOf = (lineId: string) => `line:${lineId}`;
const MEMORY_MB = 256;

/** Virtual production lines: dozens of machines that report to, and wait for, the systems around them. */
export class Lines {
  private readonly ctx: HostContext;
  private readonly data: DataLink;
  private readonly active = new Map<string, Active>();
  private readonly starting = new Set<string>();

  constructor(ctx: HostContext, data: DataLink) {
    this.ctx = ctx;
    this.data = data;
  }

  async start(lineId: string, environmentId: string | null, origin: string): Promise<{ runId: string }> {
    const { ctx } = this;
    if (this.active.has(lineId) || this.starting.has(lineId)) throw new AppError('busy', 'The line is running already');
    if (this.active.size + this.starting.size >= ctx.limits.lines)
      throw new AppError('tooMany', `Only ${ctx.limits.lines} lines may run at the same time`);
    this.starting.add(lineId);
    try {
      return await this.launch(await ctx.find('lines', lineId), environmentId, origin);
    } finally {
      this.starting.delete(lineId);
    }
  }

  private async launch(line: Line, environmentId: string | null, origin: string): Promise<{ runId: string }> {
    const { ctx } = this;
    if (line.stations.length === 0) throw new AppError('invalidLine', 'The line has no stations');
    const channels = new Set<string>();
    const ends = new Set<string>();
    const permits = new Set<string>();
    for (const s of line.stations) {
      for (const e of s.events) {
        channels.add(e.channelId);
        ends.add(`${e.channelId}|${e.actor}`);
      }
      if (s.permit) {
        channels.add(s.permit.channelId);
        ends.add(`${s.permit.channelId}|${s.permit.side}`);
        permits.add(`${s.permit.channelId}|${s.permit.side}`);
      }
    }
    const run = await DataRun.open(ctx, 'line', line, environmentId, origin, channels);
    const active: Active = {
      line,
      run,
      origin,
      figures: NOTHING,
      leases: new Map(),
      known: new Set(),
      ending: null,
      finished: false,
      skipped: 0,
    };
    this.active.set(line.id, active);
    try {
      const listen = (key: string) => (messages: TraceMessage[]) => {
        const own = messages.filter((m) => m.runId === run.runId || active.known.has(m.correlationId));
        if (own.length > 0) run.record(own);
        if (!permits.has(key)) return;
        for (const m of messages)
          if (m.direction === 'in' && m.phase === 'message' && !m.error && m.status !== 'dropped')
            void this.data
              .call(idOf(line.id), 'message', {
                channelId: m.channelId,
                side: m.side,
                address: m.address,
                payload: m.payload,
              } satisfies LineMessage)
              .catch(() => {});
      };
      // Simulated systems first, because the clients connect to them.
      for (const side of ['system', 'peer'] as const)
        for (const key of ends) {
          const [channelId, wanted] = key.split('|') as [string, 'system' | 'peer'];
          const channel = run.channel(channelId);
          if (wanted !== side) {
            if (side === 'system' && !ends.has(`${channelId}|system`))
              await run.simulate(channel, listen(`${channelId}|system`));
            continue;
          }
          // A real machine speaks for itself, so its virtual twin keeps quiet.
          if (side === 'system' && run.binding(channel) === 'real') continue;
          active.leases.set(key, await run.hold(channel, side, listen(key)));
        }
      await this.data.start({
        id: idOf(line.id),
        type: 'line',
        parts: [{ line, env: run.environment.variables } satisfies LineJob],
        memoryMb: MEMORY_MB,
        restart: false,
      });
    } catch (e) {
      this.active.delete(line.id);
      run.failed((e as Error).message);
      await run.close('failed', (e as Error).message, {});
      throw e instanceof AppError ? e : new AppError('startFailed', (e as Error).message);
    }
    return { runId: run.runId };
  }

  async stop(lineId: string): Promise<void> {
    const active = this.active.get(lineId);
    if (active) await this.end(lineId, active, 'passed', '');
  }
  private end(lineId: string, active: Active, status: 'passed' | 'failed', error: string): Promise<void> {
    active.ending ??= (async () => {
      await this.data.stop(idOf(lineId), null, 5000).catch(() => {});
      this.active.delete(lineId);
      await active.run.close(status, error, this.metrics(active));
    })();
    return active.ending;
  }
  async stopAll(): Promise<void> {
    await Promise.all([...this.active.keys()].map((id) => this.stop(id)));
  }

  report(lineId: string, name: string, data: unknown) {
    const active = this.active.get(lineId);
    if (!active) return;
    if (name === 'stats') active.figures = data as Figures;
    else if (name === 'errors') for (const e of data as ErrorCount[]) active.run.failed(e.text, '', e.count);
    else if (name === 'finished') {
      active.finished = true;
      const { failed, lastError } = active.figures;
      void this.end(
        lineId,
        active,
        failed > 0 ? 'failed' : 'passed',
        failed > 0 ? `${failed} messages could not be sent: ${lastError}` : '',
      );
    }
  }
  state(lineId: string, state: string, reason: string) {
    const active = this.active.get(lineId);
    if (!active || state !== 'ended') return;
    if (!active.ending) active.run.failed(reason);
    void this.end(lineId, active, 'failed', reason);
  }
  async ask(lineId: string, method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    const active = this.active.get(lineId);
    if (method !== 'send' || !active) throw new Error(`Unknown request: ${method}`);
    const m = params as LineSend;
    const lease = active.leases.get(`${m.channelId}|${m.actor}`);
    if (!lease) {
      active.skipped++;
      return null;
    }
    active.known.delete(m.correlationId);
    active.known.add(m.correlationId);
    if (active.known.size > 10_000) active.known.delete(active.known.values().next().value!);
    const manifest = this.ctx.manifest(active.run.channel(m.channelId).protocol);
    const request: ExecuteRequest = {
      operation:
        m.operation ||
        (m.actor === 'system'
          ? manifest.systemOperation
          : (manifest.operations.find((o) => o.actors.includes('peer'))?.name ?? '')),
      address: m.address,
      params: {},
      headers: {},
      payload: m.payload,
      correlationId: m.correlationId,
      timeoutMs: 10_000,
      runId: active.run.runId,
    };
    const result = await within(signal, 10_000, (limit) => lease.handle.execute(request, limit));
    if (result.failed) throw new Error(`${m.operation || request.operation} ${m.address}: status ${result.status}`);
    return null;
  }

  private metrics(a: Active): Record<string, number> {
    const f = a.figures;
    const seconds = Math.max(0.001, (Date.now() - a.run.startedAt) / 1000);
    return {
      created: f.created,
      finished: f.finished,
      rejected: f.rejected,
      inside: f.inside,
      avgLeadMs: f.avgLeadMs,
      perHour: f.at > 0 ? (f.finished / f.at) * 3_600_000 : 0,
      messages: f.sent,
      failed: f.failed,
      skipped: a.skipped,
      failures: f.stations.reduce((n, s) => n + s.failures, 0),
      seconds,
    };
  }
  list(): LineStatus[] {
    return [...this.active.values()].map((a) => ({
      lineId: a.line.id,
      name: a.line.name,
      runId: a.run.runId,
      startedAt: a.run.startedAt,
      items: a.line.items,
      created: a.figures.created,
      finished: a.figures.finished,
      rejected: a.figures.rejected,
      inside: a.figures.inside,
      avgLeadMs: a.figures.avgLeadMs,
      sent: a.figures.sent,
      failed: a.figures.failed,
      skipped: a.skipped,
      lastError: a.run.masker.text(a.figures.lastError),
      stations: a.figures.stations,
    }));
  }

  async serve(r: LineRequest, runId: string, environmentId: string, signal: AbortSignal) {
    if (r.action === 'start') await this.start(r.lineId, environmentId, `run ${runId}`);
    const active = this.active.get(r.lineId);
    // A line that has made all its items ends by itself, perhaps before a step asks about it.
    if (!active) {
      const last = this.last.get(r.lineId);
      if (last) return last;
      throw new Error('The line is not running');
    }
    if (r.action === 'wait') {
      const until = Date.now() + r.timeoutMs;
      while (!active.finished) {
        signal.throwIfAborted();
        if (!this.active.has(r.lineId)) break;
        if (Date.now() > until) throw new Error(`The line was not finished within ${r.timeoutMs} ms`);
        await new Promise((x) => setTimeout(x, 50));
      }
      await active.ending;
    } else if (r.action === 'stop') await this.stop(r.lineId);
    else {
      const [now] = (await this.data.call(idOf(r.lineId), 'stats').catch(() => [])) as Figures[];
      if (now) active.figures = now;
    }
    const metrics = this.metrics(active);
    this.last.set(r.lineId, metrics);
    return metrics;
  }
  private readonly last = new Map<string, Record<string, number>>();

  async release(runId: string): Promise<void> {
    for (const [id, a] of [...this.active]) if (a.origin === `run ${runId}`) await this.stop(id).catch(() => {});
  }
}
