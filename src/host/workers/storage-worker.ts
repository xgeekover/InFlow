import { parentPort, workerData } from 'node:worker_threads';
import { Rpc } from '../../shared/rpc.ts';
import { Storage } from '../storage/storage.ts';

/** The only thread that touches the database file. */
const port = parentPort!;
const storage = new Storage((workerData as { file: string }).file);
const METHODS = [
  'list',
  'save',
  'remove',
  'saveSecret',
  'secretsOf',
  'secretIds',
  'removeSecret',
  'settings',
  'setSetting',
  'createRun',
  'createRuns',
  'saveSnapshot',
  'finishRun',
  'abortStaleRuns',
  'setRunStatus',
  'unfinished',
  'prune',
  'saveState',
  'state',
  'dropState',
  'addMetrics',
  'metrics',
  'dropMetrics',
  'runs',
  'runCounts',
  'run',
  'removeRun',
  'append',
  'steps',
  'traces',
  'flows',
  'close',
] as const satisfies readonly (keyof Storage)[];

const rpc = new Rpc(
  port,
  Object.fromEntries(
    METHODS.map((m) => [m, (args: unknown[]) => (storage[m] as (...a: unknown[]) => unknown).apply(storage, args)]),
  ),
);
port.on('message', (m) => rpc.receive(m));
