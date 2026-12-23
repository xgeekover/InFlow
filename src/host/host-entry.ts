import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MANIFESTS, peerConfig } from '../adapters/registry.ts';
import { databaseFile } from '../shared/data-files.ts';
import { type EventName, type Events, Language, type ProcessView } from '../shared/ipc.ts';
import { AppError, Rpc } from '../shared/rpc.ts';
import { ControlPlane } from './control-plane.ts';
import { DataClient } from './data-client.ts';
import { RemoteSpawner } from './exec-spawn.ts';
import { adoptOldDatabase } from './storage/legacy.ts';
import { startStorage } from './storage-client.ts';

/**
 * Entry of the engine process. Main gives it the data directory, where version 1 kept its data (or
 * nothing) and the language for a first start.
 */
const dataDir = process.argv[2]!;
const oldDatabase = process.argv[3];
const database = databaseFile(dataDir);
const port = process.parentPort;

let notAdopted = '';
// Lies there until the first language is saved, so a first start that is cut short is still the first.
const firstStart = join(dataDir, 'first-start');
let isNew = !existsSync(database) || existsSync(firstStart);
try {
  if (oldDatabase && adoptOldDatabase(database, oldDatabase)) isNew = false;
} catch (e) {
  // The app is of use without it, and the old file is still there.
  notAdopted = (e as Error).message;
  isNew = false;
}
if (isNew) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(firstStart, '');
}
const { storage, stop } = startStorage(database, (reason) => {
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
const runs = new RemoteSpawner();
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
  spawn: runs.spawn,
  dataDir,
  // Whoever used the app before keeps the language it had.
  firstLanguage: isNew ? Language.catch('ko').parse(process.argv[4]) : null,
});

rpc.on<ProcessView[]>('processes', (processes) => plane.setProcesses(processes));
port.on('message', (e) => {
  const [line] = e.ports;
  // A new line to one of the processes beside, at the start and after it had to be started again.
  if (line) {
    const other = e.data === 'data' ? data : runs;
    const receive = other.attach({ postMessage: (m) => line.postMessage(m) }, line);
    line.on('message', (m) => receive(m.data));
    line.on('close', () => other.detach(line));
    line.start();
  } else rpc.receive(e.data);
});
await plane.start();
rmSync(firstStart, { force: true });
rpc.emit('ready', null);
if (notAdopted) rpc.emit('oldDataLeft', notAdopted);
