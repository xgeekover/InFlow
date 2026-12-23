import { parentPort, workerData } from 'node:worker_threads';
import { type FlowBundle, GraphExecution, type GraphJob } from '../../engine/graph-job.ts';
import type { StepRecord } from '../../engine/services.ts';
import type { StepResult, TraceMessage } from '../../shared/model.ts';
import { Rpc } from '../../shared/rpc.ts';
import type { ExecData } from '../exec-spawn.ts';
import { FileStore } from '../files.ts';

/** Runs flows away from the engine's own thread: one test run, or many workflow runs side by side. */
const port = parentPort!;
const { filesRoot, memoryMb } = workerData as ExecData;
// A document takes several times its size once it is taken apart.
let lastLock = 0;
const files = new FileStore(filesRoot, (memoryMb / 8) * 1024 * 1024, async (paths) => {
  const id = ++lastLock;
  await rpc.call('lock', { id, paths });
  return () => rpc.emit('unlock', id);
});
const bundles = new Map<string, FlowBundle>();
const running = new Map<string, GraphExecution>();

const FLUSH_MS = 20;
const FLUSH_SIZE = 200;

/** Collects small messages for a moment, so many of them cross to the engine as one. */
function batched<T>(send: (items: T[]) => void, delay: number) {
  let items: T[] = [];
  let timer: NodeJS.Timeout | null = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (items.length === 0) return;
    const all = items;
    items = [];
    send(all);
  };
  return {
    flush,
    add: (item: T) => {
      items.push(item);
      if (items.length >= FLUSH_SIZE) flush();
      else timer ??= setTimeout(flush, delay);
    },
  };
}
const steps = batched<{ runId: string; step: StepResult }>((items) => rpc.emit('steps', items), FLUSH_MS);

type Saving = { runId: string; key: string; record: StepRecord | null };
let saving: Saving[] = [];
let saved: Promise<(string | null)[]> | null = null;
/** Records made within the same turn, also those of other runs, are written in one transaction. */
async function save(item: Saving): Promise<void> {
  const at = saving.push(item) - 1;
  saved ??= new Promise((resolve, reject) => {
    setImmediate(() => {
      const items = saving;
      saving = [];
      saved = null;
      // First, so that a run cut off right here has no finished step that its history does not know.
      steps.flush();
      rpc.call<(string | null)[]>('record', items).then(resolve, reject);
    });
  });
  const error = (await saved)[at];
  if (error) throw new Error(error);
}

const rpc: Rpc = new Rpc(port, {
  prepare: (bundle: FlowBundle) => {
    bundles.set(bundle.id, bundle);
  },
  forget: (id: string) => {
    bundles.delete(id);
  },
  run: async ({ bundleId, job }: { bundleId: string; job: GraphJob }, signal: AbortSignal) => {
    const bundle = bundles.get(bundleId);
    if (!bundle) throw new Error('The flow was not prepared');
    const { runId } = job;
    const ask = <T>(name: string, request: unknown, s: AbortSignal) =>
      rpc.call<T>('service', { runId, name, request }, s);
    const execution = new GraphExecution(
      bundle,
      job,
      {
        execute: (channelId, side, request, s) => rpc.call('execute', { runId, channelId, side, request }, s),
        fault: (channelId, side, spec) => rpc.call('fault', { runId, channelId, side, spec }),
        record: (key, record) => save({ runId, key, record }),
        step: (step) => steps.add({ runId, step }),
        services: {
          file: (request) => files.run(request),
          workflow: (r, s) => ask('workflow', r, s),
          pipeline: (r, s) => ask('pipeline', r, s),
          line: (r, s) => ask('line', r, s),
          load: (r, s) => ask('load', r, s),
        },
      },
      signal,
    );
    running.set(runId, execution);
    try {
      return await execution.run();
    } finally {
      running.delete(runId);
      steps.flush();
    }
  },
});
rpc.on<{ runId: string; messages: TraceMessage[] }>('trace', ({ runId, messages }) =>
  running.get(runId)?.add(messages),
);
port.on('message', (m) => rpc.receive(m));
