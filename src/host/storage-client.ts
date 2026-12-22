import { Worker } from 'node:worker_threads';
import { Rpc } from '../shared/rpc.ts';
import type { Storage } from './storage/storage.ts';
import { workerUrl } from './worker-path.ts';

/** The storage API with every call turned into a message. */
export type StorageClient = {
  [K in keyof Storage]: Storage[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
};

export function startStorage(
  file: string,
  onCrash: (reason: string) => void,
): { storage: StorageClient; stop: () => Promise<void> } {
  const worker = new Worker(workerUrl('storage-worker'), { workerData: { file }, name: 'storage', stderr: true });
  const rpc = new Rpc(worker);
  let stopping = false;
  const crashed = (reason: string) => {
    rpc.close(new Error(`Storage stopped: ${reason}`));
    if (!stopping) onCrash(reason);
  };
  worker.on('message', (m) => rpc.receive(m));
  worker.on('error', (e) => crashed((e as Error).message));
  worker.on('exit', (code) => crashed(`exit code ${code}`));
  const storage = new Proxy({} as StorageClient, {
    get: (_, method: string) => (method === 'then' ? undefined : (...args: unknown[]) => rpc.call(method, args)),
  });
  return {
    storage,
    stop: async () => {
      stopping = true;
      await storage.close().catch(() => {});
      await worker.terminate();
    },
  };
}
