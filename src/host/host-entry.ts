import { join } from 'node:path';
import { MANIFESTS, peerConfig } from '../adapters/registry.ts';
import type { EventName, Events, ProcessView } from '../shared/ipc.ts';
import { AppError, Rpc } from '../shared/rpc.ts';
import { ControlPlane } from './control-plane.ts';
import { DataClient } from './data-client.ts';
import { startStorage } from './storage-client.ts';

/** Entry of the engine process. Main starts it with the data directory as the only argument. */
const dataDir = process.argv[2]!;
const port = process.parentPort;

const { storage, stop } = startStorage(join(dataDir, 'flowcraft.db'), (reason) => {
  // Nothing can be saved any more, so Main restarts this process.
  console.error(`storage stopped: ${reason}`);
  process.exit(3);
});

const rpc: Rpc = new Rpc(
  { postMessage: (m) => port.postMessage(m) },
  {
    request: ({ name, input }: { name: string; input: unknown }, signal: AbortSignal) => {
      const handlers = plane.handlers as Record<string, (input: never, signal: AbortSignal) => Promise<unknown>>;
      if (!Object.hasOwn(handlers, name)) throw new AppError('unknownRequest', `Unknown request: ${name}`);
      return handlers[name]!(input as never, signal);
    },
    saveSecret: ({ id, label, ciphertext }: { id: string; label: string; ciphertext: string }) =>
      storage.saveSecret(id, label, ciphertext),
    exportReport: (p: { runId: string; format: 'html' | 'xlsx'; language: 'ko' | 'en'; path: string }) =>
      plane.exportReport(p.runId, p.format, p.language, p.path),
    installPlugin: (path: string) => plane.plugins.install(path),
    setFilesRoot: (path: string) => plane.setFilesRoot(path),
    shutdown: async () => {
      await plane.stop();
      await stop();
    },
  },
);

let data!: DataClient;
const plane = new ControlPlane({
  storage,
  manifests: MANIFESTS,
  peerConfig,
  resolveSecrets: (items) => rpc.call('secrets.resolve', items),
  sealSecret: (value) => rpc.call('secrets.seal', value),
  emit: <K extends EventName>(name: K, data: Events[K]) => rpc.emit(name, data),
  data: (events) => {
    data = new DataClient(events);
    return data;
  },
  dataDir,
});

rpc.on<ProcessView[]>('processes', (processes) => plane.setProcesses(processes));
port.on('message', (e) => {
  const [line] = e.ports;
  // A new line to the data process, at the start and after it had to be started again.
  if (line) {
    const receive = data.attach({ postMessage: (m) => line.postMessage(m) }, line);
    line.on('message', (m) => receive(m.data));
    line.on('close', () => data.detach(line));
    line.start();
  } else rpc.receive(e.data);
});
await plane.start();
rpc.emit('ready', null);
