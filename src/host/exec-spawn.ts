import { Worker } from 'node:worker_threads';
import type { PortLike } from '../shared/rpc.ts';
import { workerUrl } from './worker-path.ts';

export interface ExecData {
  filesRoot: string;
  memoryMb: number;
}
export interface WorkerEvents {
  message(message: unknown): void;
  /** Called once, unless the Worker was terminated. */
  ended(reason: { outOfMemory: boolean; message: string }): void;
}
export interface Spawned {
  postMessage(message: unknown): void;
  terminate(): Promise<void>;
}
/** Starts a Worker for flows, here or in another process. */
export type Spawn = (name: string, data: ExecData, events: WorkerEvents) => Spawned;

export const spawnHere: Spawn = (name, data, events) => {
  const worker = new Worker(workerUrl('exec-worker'), {
    workerData: data,
    name,
    resourceLimits: { maxOldGenerationSizeMb: data.memoryMb },
    stdout: true,
    stderr: true,
  });
  let over = false;
  const ended = (e: NodeJS.ErrnoException) => {
    if (over) return;
    over = true;
    events.ended({ outOfMemory: e.code === 'ERR_WORKER_OUT_OF_MEMORY', message: e.message });
  };
  worker.on('message', (m) => events.message(m));
  worker.on('error', (e) => ended(e as NodeJS.ErrnoException));
  worker.on('exit', (code) => ended(new Error(`exit code ${code}`)));
  return {
    postMessage: (m) => worker.postMessage(m),
    terminate: async () => {
      over = true;
      await worker.terminate();
    },
  };
};

type ToRuns = { w: number } & ({ spawn: { name: string; data: ExecData } } | { m: unknown } | { end: true });
type FromRuns = { w: number } & (
  | { m: unknown }
  | { ended: { outOfMemory: boolean; message: string } }
  | { gone: true }
);

/**
 * The other end, in a process that does nothing else. V8 ends a whole process when a Worker asks
 * for one large block beyond its limit, so a memory limit alone does not protect the engine.
 */
export function serveSpawns(port: PortLike, spawn: Spawn = spawnHere): (message: unknown) => void {
  const workers = new Map<number, Spawned>();
  const send = (m: FromRuns) => port.postMessage(m);
  return (message) => {
    const m = message as ToRuns;
    if ('spawn' in m)
      workers.set(
        m.w,
        spawn(m.spawn.name, m.spawn.data, {
          message: (body) => send({ w: m.w, m: body }),
          ended: (ended) => {
            workers.delete(m.w);
            send({ w: m.w, ended });
          },
        }),
      );
    else if ('end' in m) {
      const gone = () => send({ w: m.w, gone: true });
      (workers.get(m.w)?.terminate() ?? Promise.resolve()).then(gone, gone);
      workers.delete(m.w);
    } else workers.get(m.w)?.postMessage(m.m);
  };
}

/** Nobody waits longer than this for a Worker to end, or a process that hangs would hold up the engine. */
const END_MS = 10_000;

/** The engine's line to that process. When it dies its Workers have ended, and new ones wait for the next. */
export class RemoteSpawner {
  private readonly workers = new Map<number, WorkerEvents>();
  /** Those that were told to end and may still be at work. */
  private readonly ending = new Map<number, () => void>();
  private queue: ToRuns[] = [];
  private port: PortLike | null = null;
  private line: unknown = null;
  private next = 1;

  attach(port: PortLike, line: unknown = port): (message: unknown) => void {
    if (this.port) this.lost();
    this.port = port;
    this.line = line;
    for (const m of this.queue.splice(0)) port.postMessage(m);
    return (message) => {
      if (this.line !== line) return;
      const m = message as FromRuns;
      const events = this.workers.get(m.w);
      if ('gone' in m) {
        this.ending.get(m.w)?.();
        this.ending.delete(m.w);
      } else if ('m' in m) events?.message(m.m);
      else {
        this.workers.delete(m.w);
        events?.ended(m.ended);
      }
    };
  }
  detach(line: unknown) {
    if (this.line === line) this.lost();
  }
  private lost() {
    this.port = null;
    this.line = null;
    const all = [...this.workers.values()];
    this.workers.clear();
    for (const gone of this.ending.values()) gone();
    this.ending.clear();
    for (const w of all) w.ended({ outOfMemory: false, message: 'The process for flows stopped' });
  }
  private send(m: ToRuns) {
    if (this.port) this.port.postMessage(m);
    else this.queue.push(m);
  }
  readonly spawn: Spawn = (name, data, events) => {
    const w = this.next++;
    this.workers.set(w, events);
    this.send({ w, spawn: { name, data } });
    return {
      postMessage: (m) => {
        // What was meant for a Worker that is gone must not reach the next process.
        if (this.workers.has(w)) this.send({ w, m });
      },
      terminate: async () => {
        if (!this.workers.delete(w)) return;
        this.send({ w, end: true });
        // Without a process it has not begun.
        if (!this.port) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, END_MS);
          this.ending.set(w, () => {
            clearTimeout(timer);
            resolve();
          });
        });
        this.ending.delete(w);
      },
    };
  };
}
