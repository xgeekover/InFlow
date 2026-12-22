import { AppError, type PortLike, Rpc } from '../shared/rpc.ts';
import type { DataEvents, DataJob } from './data-plane.ts';
import type { DataLink } from './jobs.ts';

/**
 * The engine's line to the data process. That process may end and come back without the engine:
 * streams are then started again where they were, and everything else is reported as ended.
 */
export class DataClient implements DataLink {
  private readonly events: DataEvents;
  private readonly jobs = new Map<string, { job: DataJob; restarts: number }>();
  private rpc: Rpc | null = null;
  private line: unknown = null;
  private readonly waiting: (() => void)[] = [];

  constructor(events: DataEvents) {
    this.events = events;
  }

  /** Called with every new connection. Feed what arrives into the function that comes back. */
  attach(port: PortLike, line: unknown = port): (message: unknown) => void {
    this.line = line;
    this.rpc?.close(new AppError('dataStopped', 'The data process stopped'));
    const rpc = new Rpc(port, {
      ask: (p: { id: string; method: string; params: unknown }, signal: AbortSignal) =>
        this.events.ask(p.id, p.method, p.params, signal),
    });
    rpc.on<{ id: string; name: string; data: unknown }>('report', (r) => this.events.report(r.id, r.name, r.data));
    rpc.on<{ id: string; state: 'running' | 'restarting' | 'ended'; reason: string; restarts: number }>(
      'state',
      (s) => {
        const known = this.jobs.get(s.id);
        this.events.state(s.id, s.state, s.reason, s.restarts + (known?.restarts ?? 0));
        if (s.state === 'ended') this.jobs.delete(s.id);
      },
    );
    this.rpc = rpc;
    for (const w of this.waiting.splice(0)) w();
    for (const [id, known] of [...this.jobs]) this.revive(id, known);
    return (m) => rpc.receive(m);
  }
  private revive(id: string, known: { job: DataJob; restarts: number }) {
    const reason = 'The data process stopped';
    if (!known.job.restart) {
      this.jobs.delete(id);
      this.events.state(id, 'ended', reason, known.restarts);
      return;
    }
    known.restarts++;
    this.events.state(id, 'restarting', reason, known.restarts);
    const again = () => {
      if (this.jobs.get(id) !== known) return;
      this.live()
        .then((rpc) => rpc.call('start', { ...known.job, again: true }))
        .then(
          () => this.events.state(id, 'running', '', known.restarts),
          () => setTimeout(again, 2000),
        );
    };
    again();
  }
  /** The line is gone. A newer one may be there already. */
  detach(line: unknown) {
    if (this.line !== line) return;
    this.rpc?.close(new AppError('dataStopped', 'The data process stopped'));
    this.rpc = null;
  }

  private async live(): Promise<Rpc> {
    while (!this.rpc) await new Promise<void>((resolve) => this.waiting.push(resolve));
    return this.rpc;
  }
  async start(job: DataJob): Promise<void> {
    await (await this.live()).call('start', job);
    this.jobs.set(job.id, { job, restarts: 0 });
  }
  async call(id: string, method: string, params: unknown = null): Promise<unknown[]> {
    return (await this.live()).call('call', { id, method, params });
  }
  async stop(id: string, params: unknown, timeoutMs: number): Promise<unknown[]> {
    this.jobs.delete(id);
    return (await this.live()).call('stop', { id, params, timeoutMs });
  }
  async crash(id: string): Promise<void> {
    await (await this.live()).call('crash', id);
  }
}
