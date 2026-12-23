import { Worker } from 'node:worker_threads';
import { AppError, type Handler, Rpc } from '../shared/rpc.ts';
import { workerUrl } from './worker-path.ts';

export type DataJobType = 'pipeline' | 'line' | 'load';
export interface DataJob {
  id: string;
  type: DataJobType;
  /** One Worker for each. */
  parts: unknown[];
  memoryMb: number;
  /** Comes back after a crash and keeps trying. */
  restart: boolean;
  /** It ran before, in a data process that has ended since. */
  again?: boolean;
}
export interface DataEvents {
  /** Something a Worker reports: figures, messages, its end. */
  report(id: string, name: string, data: unknown): void;
  /** `restarts` counts how often a Worker had to be started again. */
  state(id: string, state: 'running' | 'restarting' | 'ended', reason: string, restarts: number): void;
  /** What a Worker asks of the engine, such as starting a workflow. */
  ask(id: string, method: string, params: unknown, signal: AbortSignal): Promise<unknown>;
}

const RETRY_MIN = 1000;
const RETRY_MAX = 30_000;
/** A Worker that ran this long was fine, so the next crash begins with a short wait again. */
const HEALTHY_MS = 60_000;

class Part {
  worker: Worker | null = null;
  rpc: Rpc | null = null;
  startedAt = 0;
  /** It has begun. Until then whoever waits for the start hears about a failure. */
  up = false;
  waits = 0;
  timer: NodeJS.Timeout | null = null;
  readonly data: unknown;
  constructor(data: unknown) {
    this.data = data;
  }
}
interface Running {
  job: DataJob;
  parts: Part[];
  stopping: boolean;
  restarts: number;
}

/**
 * The fast side of the app, in a process of its own: streams, lines and load. Each job has its own
 * Workers with a memory limit, so one that fails or fills its memory ends alone.
 */
export class DataPlane {
  private readonly events: DataEvents;
  private readonly jobs = new Map<string, Running>();

  constructor(events: DataEvents) {
    this.events = events;
  }

  async start(job: DataJob): Promise<void> {
    if (this.jobs.has(job.id)) throw new AppError('busy', 'This is running already');
    const running: Running = { job, parts: job.parts.map((p) => new Part(p)), stopping: false, restarts: 0 };
    this.jobs.set(job.id, running);
    try {
      // One after the other: the first one may prepare what the others build on.
      for (const part of running.parts) {
        if (running.stopping) throw new AppError('workerStopped', 'It was stopped while it started');
        await this.launch(running, part, job.again === true);
      }
      // Nobody begins before all are there, or the work would be shared out again while it runs.
      await Promise.all(running.parts.map((p) => p.rpc!.call('begin')));
      for (const p of running.parts) p.up = p.worker !== null;
      if (running.parts.some((p) => !p.up)) throw new AppError('workerStopped', 'The worker stopped');
    } catch (e) {
      running.stopping = true;
      if (this.jobs.get(job.id) === running) this.jobs.delete(job.id);
      await Promise.all(running.parts.map((p) => this.end(p)));
      throw e;
    }
    this.events.state(job.id, 'running', '', 0);
  }

  private async launch(running: Running, part: Part, again: boolean): Promise<void> {
    const { job } = running;
    const worker = new Worker(workerUrl(`${job.type}-worker`), {
      workerData: { data: part.data, again },
      name: `${job.type} ${job.id}`.slice(0, 60),
      resourceLimits: { maxOldGenerationSizeMb: job.memoryMb },
      stdout: true,
      stderr: true,
    });
    const rpc = new Rpc(worker, {
      ask: ({ method, params }: { method: string; params: unknown }, signal: AbortSignal) =>
        this.events.ask(job.id, method, params, signal),
    });
    part.worker = worker;
    part.rpc = rpc;
    part.startedAt = Date.now();
    part.up = false;
    worker.on('message', (m) => rpc.receive(m));
    rpc.on<{ name: string; data: unknown }>('report', ({ name, data }) => this.events.report(job.id, name, data));
    const gone = (e: unknown) => {
      if (part.worker !== worker) return;
      part.worker = null;
      const { code, message } = (e ?? {}) as NodeJS.ErrnoException;
      const reason =
        code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? `Used more than its ${job.memoryMb} MB of memory`
          : (message ?? 'unknown reason');
      const { up } = part;
      rpc.close(new AppError('workerStopped', `The worker stopped: ${reason}`));
      if (up && !running.stopping) this.crashed(running, part, reason);
    };
    worker.on('error', gone);
    worker.on('exit', (code) => gone(new Error(`exit code ${code}`)));
    try {
      await rpc.call('start');
    } catch (e) {
      await this.end(part);
      throw e;
    }
  }

  private crashed(running: Running, part: Part, reason: string) {
    const { job } = running;
    if (!job.restart) {
      void this.stop(job.id).then(() => this.events.state(job.id, 'ended', reason, running.restarts));
      return;
    }
    if (Date.now() - part.startedAt > HEALTHY_MS) part.waits = 0;
    const wait = Math.min(RETRY_MIN * 2 ** part.waits++, RETRY_MAX);
    running.restarts++;
    this.events.state(job.id, 'restarting', reason, running.restarts);
    part.timer = setTimeout(() => {
      part.timer = null;
      this.launch(running, part, true)
        .then(() => part.rpc!.call('begin'))
        .then(
          () => {
            part.up = part.worker !== null;
            if (running.stopping) return this.end(part);
            if (part.up) this.events.state(job.id, 'running', '', running.restarts);
            else this.crashed(running, part, 'The worker stopped');
          },
          // Until it has begun nobody else hears of its end, so it is counted once, here.
          async (e) => {
            await this.end(part);
            if (!running.stopping) this.crashed(running, part, (e as Error).message);
          },
        );
    }, wait);
  }

  private running(id: string): Running {
    const found = this.jobs.get(id);
    if (!found) throw new AppError('notRunning', 'This is not running');
    return found;
  }
  /** Asks every Worker of a job, or the first one that knows. */
  async call(id: string, method: string, params: unknown = null, signal?: AbortSignal): Promise<unknown[]> {
    return Promise.all(
      this.running(id).parts.map((p) =>
        p.worker && p.rpc
          ? p.rpc.call(method, params, signal)
          : Promise.reject(new AppError('notRunning', 'The worker is being started again')),
      ),
    );
  }

  /** Lets the Workers finish what they have, and ends those that do not in time. */
  async stop(id: string, params: unknown = null, timeoutMs = 10_000): Promise<unknown[]> {
    const running = this.running(id);
    running.stopping = true;
    this.jobs.delete(id);
    return Promise.all(
      running.parts.map(async (p) => {
        if (p.timer) clearTimeout(p.timer);
        const result = p.worker
          ? await p.rpc!.call('stop', params, AbortSignal.timeout(timeoutMs + 2000)).catch((e: Error) => ({
              complete: false,
              error: e.message,
            }))
          : { complete: false };
        await this.end(p);
        return result;
      }),
    );
  }
  /** Ends the Workers without a warning, as a crash would. Used to test that nothing gets lost. */
  async crash(id: string): Promise<void> {
    await Promise.all(this.running(id).parts.map((p) => p.worker?.terminate()));
  }

  private async end(part: Part) {
    const { worker } = part;
    part.worker = null;
    part.rpc?.close(new AppError('workerStopped', 'The worker was stopped'));
    await worker?.terminate();
  }
  async stopAll(): Promise<void> {
    await Promise.all([...this.jobs.keys()].map((id) => this.stop(id, { mode: 'stop', timeoutMs: 5000 }, 5000)));
  }
  /** The same calls for whoever is in another process. */
  readonly handlers: Record<string, Handler> = {
    start: (job: DataJob) => this.start(job),
    call: (p: { id: string; method: string; params: unknown }) => this.call(p.id, p.method, p.params),
    stop: (p: { id: string; params: unknown; timeoutMs: number }) => this.stop(p.id, p.params, p.timeoutMs),
    crash: (id: string) => this.crash(id),
    stopAll: () => this.stopAll(),
  };
}
