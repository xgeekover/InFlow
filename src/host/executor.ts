import type { FlowBundle, GraphJob, JobLink, JobResult } from '../engine/graph-job.ts';
import type { Services, StepRecord } from '../engine/services.ts';
import type { ExecuteRequest } from '../engine/types.ts';
import type { FaultSpec, Side, StepResult, TraceMessage } from '../shared/model.ts';
import { AppError, Rpc } from '../shared/rpc.ts';
import type { ExecData, Spawn, Spawned } from './exec-spawn.ts';
import { Locks } from './locks.ts';

/** Where flows are carried out. */
export interface Executor {
  run(bundle: FlowBundle, job: GraphJob, link: JobLink, signal: AbortSignal): Promise<JobResult>;
  /** Messages of a run, in the order in which they happened. */
  trace(runId: string, messages: TraceMessage[]): void;
}

/** Flows whose definition is still known to a Worker, so the next run does not send it again. */
const MAX_BUNDLES = 100;

/** Files that are being changed, over all Workers. */
const files = new Locks();

/** One Worker with a memory limit. What goes wrong inside ends its runs and nothing else. */
class ExecWorker {
  readonly runs = new Map<string, JobLink>();
  private readonly worker: Spawned;
  private readonly rpc: Rpc;
  private readonly bundles = new Map<string, Promise<void>>();
  private readonly locks = new Map<number, () => void>();
  dead = false;

  constructor(spawn: Spawn, name: string, data: ExecData, onExit: (w: ExecWorker) => void) {
    this.worker = spawn(name, data, {
      message: (m) => this.rpc.receive(m as never),
      ended: ({ outOfMemory, message }) => {
        if (this.dead) return;
        this.dead = true;
        files.releaseAll(this);
        this.rpc.close(
          outOfMemory
            ? new AppError('outOfMemory', `The run used more than its ${data.memoryMb} MB of memory and was stopped`)
            : new AppError('workerStopped', `The worker stopped: ${message}`),
        );
        onExit(this);
      },
    });
    const link = (runId: string): JobLink => {
      const found = this.runs.get(runId);
      if (!found) throw new Error('The run is over');
      return found;
    };
    this.rpc = new Rpc(this.worker, {
      lock: async ({ id, paths }: { id: number; paths: string[] }) => {
        const release = await files.take(paths, this);
        if (this.dead) release();
        else this.locks.set(id, release);
      },
      execute: (p: { runId: string; channelId: string; side: Side; request: ExecuteRequest }, signal: AbortSignal) =>
        link(p.runId).execute(p.channelId, p.side, p.request, signal),
      fault: (p: { runId: string; channelId: string; side: Side; spec: FaultSpec | null }) =>
        link(p.runId).fault(p.channelId, p.side, p.spec),
      // Items of many runs. What goes wrong for one of them is no business of the others.
      record: async (items: { runId: string; key: string; record: StepRecord | null }[]) => {
        const results = await Promise.allSettled(items.map(async (i) => link(i.runId).record(i.key, i.record)));
        return results.map((r) => (r.status === 'fulfilled' ? null : (r.reason as Error).message));
      },
      service: (p: { runId: string; name: keyof Services; request: never }, signal: AbortSignal) =>
        (link(p.runId).services[p.name] as (r: never, s: AbortSignal) => Promise<unknown>)(p.request, signal),
    });
    this.rpc.on<number>('unlock', (id) => {
      this.locks.get(id)?.();
      this.locks.delete(id);
    });
    this.rpc.on<{ runId: string; step: StepResult }[]>('steps', (items) => {
      for (const { runId, step } of items) this.runs.get(runId)?.step(step);
    });
  }

  async run(bundle: FlowBundle, job: GraphJob, link: JobLink, signal: AbortSignal): Promise<JobResult> {
    this.runs.set(job.runId, link);
    try {
      const ready = this.bundles.get(bundle.id) ?? this.rpc.call<void>('prepare', bundle);
      // Moved to the end, so the oldest one is the one that was not used for longest.
      this.bundles.delete(bundle.id);
      this.bundles.set(bundle.id, ready);
      if (this.bundles.size > MAX_BUNDLES) this.forgetOldest();
      await ready;
      return await this.rpc.call<JobResult>('run', { bundleId: bundle.id, job }, signal);
    } finally {
      this.runs.delete(job.runId);
    }
  }
  private forgetOldest() {
    const [oldest] = this.bundles.keys();
    this.bundles.delete(oldest!);
    // A run that has already begun holds its own reference.
    this.rpc.call('forget', oldest).catch(() => {});
  }
  trace(runId: string, messages: TraceMessage[]) {
    if (this.runs.has(runId)) this.rpc.emit('trace', { runId, messages });
  }
  async stop(): Promise<void> {
    if (this.dead) return;
    this.dead = true;
    this.rpc.close(new AppError('workerStopped', 'The worker was stopped'));
    await this.worker.terminate();
    files.releaseAll(this);
  }
}

/** A Worker for a single run, which ends with it. A test run may hold a lot of messages. */
export function dedicated(spawn: Spawn, limits: () => ExecData): Executor {
  const owners = new Map<string, ExecWorker>();
  return {
    run: async (bundle, job, link, signal) => {
      const worker = new ExecWorker(spawn, 'run', limits(), () => {});
      owners.set(job.runId, worker);
      try {
        return await worker.run(bundle, job, link, signal);
      } finally {
        owners.delete(job.runId);
        await worker.stop();
      }
    },
    trace: (runId, messages) => owners.get(runId)?.trace(runId, messages),
  };
}

/** A few Workers that share many short runs. */
export class SharedWorkers implements Executor {
  private readonly spawn: Spawn;
  private readonly limits: () => ExecData & { workers: number };
  private workers: ExecWorker[] = [];

  constructor(spawn: Spawn, limits: () => ExecData & { workers: number }) {
    this.spawn = spawn;
    this.limits = limits;
  }
  private pick(): ExecWorker {
    const { workers, ...data } = this.limits();
    const idle = this.workers.find((w) => w.runs.size === 0);
    if (idle) return idle;
    if (this.workers.length < workers) {
      const made = new ExecWorker(this.spawn, `workflows ${this.workers.length + 1}`, data, (w) => {
        this.workers = this.workers.filter((x) => x !== w);
      });
      this.workers.push(made);
      return made;
    }
    return this.workers.reduce((a, b) => (b.runs.size < a.runs.size ? b : a));
  }
  run(bundle: FlowBundle, job: GraphJob, link: JobLink, signal: AbortSignal): Promise<JobResult> {
    return this.pick().run(bundle, job, link, signal);
  }
  trace(runId: string, messages: TraceMessage[]) {
    for (const w of this.workers) w.trace(runId, messages);
  }
  get size(): number {
    return this.workers.length;
  }
  async stop(): Promise<void> {
    await Promise.all(this.workers.splice(0).map((w) => w.stop()));
  }
}
