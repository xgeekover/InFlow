import { join } from 'node:path';
import { MANIFESTS, peerConfig } from '../adapters/registry.ts';
import type { EventName, Events } from '../shared/ipc.ts';
import { AppError, Rpc } from '../shared/rpc.ts';
import { startStorage } from './storage-client.ts';
import { Workbench } from './workbench.ts';

/** Entry of the engine process. Main starts it with the data directory as the only argument. */
const dataDir = process.argv[2]!;
const port = process.parentPort;

const { storage, stop } = startStorage(join(dataDir, 'workbench.db'), (reason) => {
  // Nothing can be saved any more, so Main restarts this process.
  console.error(`storage stopped: ${reason}`);
  process.exit(3);
});

const rpc: Rpc = new Rpc(
  { postMessage: (m) => port.postMessage(m) },
  {
    request: ({ name, input }: { name: string; input: unknown }, signal: AbortSignal) => {
      const handlers = workbench.handlers as Record<string, (input: never, signal: AbortSignal) => Promise<unknown>>;
      if (!Object.hasOwn(handlers, name)) throw new AppError('unknownRequest', `Unknown request: ${name}`);
      return handlers[name]!(input as never, signal);
    },
    saveSecret: ({ id, label, ciphertext }: { id: string; label: string; ciphertext: string }) =>
      storage.saveSecret(id, label, ciphertext),
    exportReport: (p: { runId: string; format: 'html' | 'xlsx'; language: 'ko' | 'en'; path: string }) =>
      workbench.exportReport(p.runId, p.format, p.language, p.path),
    shutdown: async () => {
      await workbench.stop();
      await stop();
    },
  },
);

const workbench = new Workbench({
  storage,
  manifests: MANIFESTS,
  peerConfig,
  resolveSecrets: (items) => rpc.call('secrets.resolve', items),
  emit: <K extends EventName>(name: K, data: Events[K]) => rpc.emit(name, data),
  dataDir,
});

port.on('message', (e: { data: unknown }) => rpc.receive(e.data));
await workbench.start();
rpc.emit('ready', null);
