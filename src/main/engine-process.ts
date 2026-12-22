import { join } from 'node:path';
import { app, MessageChannelMain, type UtilityProcess, utilityProcess } from 'electron';
import { EVENT_NAMES, type EventName, type Events, type ProcessView } from '../shared/ipc.ts';
import { Rpc } from '../shared/rpc.ts';
import type { SecretVault } from './secret-vault.ts';

const MAX_RESTARTS = 3;
const RESTART_WINDOW = 60_000;
const STOP_TIMEOUT = 15_000;
/** The data process may come back as often as it likes, but not in a tight circle. */
const DATA_WAITS = [0, 1000, 5000, 15_000];
const METRICS_MS = 1000;
const ENGINE = 'FlowCraft Engine';
const DATA = 'FlowCraft Data';

type Listener = <K extends EventName>(name: K, data: Events[K]) => void;

/**
 * Starts the engine and, beside it, the process for streams, lines and load tests. Passes requests
 * on, and brings back whichever of the two dies. The data process never takes the engine with it.
 */
export class EngineProcess {
  private readonly dataDir: string;
  private readonly vault: Pick<SecretVault, 'resolve' | 'protect'>;
  private readonly listeners = new Set<Listener>();
  private child: UtilityProcess | null = null;
  private data: UtilityProcess | null = null;
  private rpc: Rpc | null = null;
  private ready: Promise<void> = Promise.reject(new Error('The engine has not started'));
  private stopping = false;
  private crashes: number[] = [];
  private dataCrashes: number[] = [];
  private dataTimer: NodeJS.Timeout | null = null;
  private metrics: NodeJS.Timeout | null = null;
  /** The last lines the engine printed, for the self-check report. */
  readonly log: string[] = [];

  constructor(dataDir: string, vault: Pick<SecretVault, 'resolve' | 'protect'>) {
    this.dataDir = dataDir;
    this.vault = vault;
    this.ready.catch(() => {});
  }
  onEvent(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private emit<K extends EventName>(name: K, data: Events[K]) {
    for (const l of this.listeners) l(name, data);
  }
  private fork(file: string, serviceName: string, args: string[]): UtilityProcess {
    const child = utilityProcess.fork(join(import.meta.dirname, file), args, { serviceName, stdio: 'pipe' });
    const note = (chunk: Buffer) => {
      this.log.push(chunk.toString());
      if (this.log.length > 200) this.log.shift();
    };
    child.stdout?.on('data', note);
    child.stderr?.on('data', note);
    return child;
  }

  start(): Promise<void> {
    const child = this.fork('host.js', ENGINE, [this.dataDir]);
    const rpc = new Rpc(child, {
      'secrets.resolve': (items: { id: string; ciphertext: string | null }[]) => this.vault.resolve(items),
      'secrets.seal': (value: string) => this.vault.protect(value),
    });
    this.child = child;
    this.rpc = rpc;
    child.on('message', (m) => rpc.receive(m));
    for (const name of EVENT_NAMES) rpc.on(name, (data: never) => this.emit(name, data));
    this.ready = new Promise((resolve, reject) => {
      rpc.on('ready', () => {
        resolve();
        this.emit('host.status', { state: 'ready', reason: '' });
      });
      child.on('exit', (code) => {
        const reason = `The engine stopped (code ${code})`;
        rpc.close(new Error(reason));
        reject(new Error(reason));
        if (this.child === child && !this.stopping) this.restart(reason);
      });
    });
    this.ready.catch(() => {});
    this.startData();
    this.metrics ??= setInterval(() => this.rpc?.emit('processes', processes()), METRICS_MS);
    return this.ready;
  }

  private startData() {
    if (this.dataTimer) clearTimeout(this.dataTimer);
    this.dataTimer = null;
    const data = this.fork('data.js', DATA, []);
    this.data = data;
    // The two talk to each other directly, so events at stream speed never pass through Main.
    const { port1, port2 } = new MessageChannelMain();
    this.child?.postMessage(null, [port1]);
    data.postMessage(null, [port2]);
    data.on('exit', () => {
      if (this.data !== data || this.stopping) return;
      this.data = null;
      const now = Date.now();
      this.dataCrashes = [...this.dataCrashes.filter((t) => now - t < RESTART_WINDOW), now];
      const wait = DATA_WAITS[Math.min(this.dataCrashes.length, DATA_WAITS.length) - 1]!;
      this.dataTimer = setTimeout(() => this.startData(), wait);
    });
  }
  /** Ends the data process as a crash would. For the check of a build. */
  crashData() {
    this.data?.kill();
  }

  private restart(reason: string) {
    // Without the engine nobody controls what runs over there.
    this.endData();
    const now = Date.now();
    this.crashes = [...this.crashes.filter((t) => now - t < RESTART_WINDOW), now];
    if (this.crashes.length > MAX_RESTARTS) {
      this.emit('host.status', { state: 'failed', reason });
      return;
    }
    this.emit('host.status', { state: 'restarting', reason });
    void this.start();
  }
  private endData() {
    if (this.dataTimer) clearTimeout(this.dataTimer);
    this.dataTimer = null;
    const data = this.data;
    this.data = null;
    data?.kill();
  }

  async call<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    await this.ready;
    return this.rpc!.call<T>(method, params, signal);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.metrics) clearInterval(this.metrics);
    if (!this.child) return;
    // Streams finish what they have read, so this comes before the data process goes.
    await this.rpc?.call('shutdown', null, AbortSignal.timeout(STOP_TIMEOUT)).catch(() => {});
    this.child.kill();
    this.child = null;
    this.endData();
  }
}

function processes(): ProcessView[] {
  const known: Record<string, string> = { Browser: 'main', Tab: 'ui', [ENGINE]: 'engine', [DATA]: 'data' };
  const out = new Map<string, ProcessView>();
  for (const m of app.getAppMetrics()) {
    const name = known[m.name ?? ''] ?? known[m.serviceName ?? ''] ?? known[m.type] ?? 'other';
    const p = out.get(name) ?? { name, cpu: 0, memoryMb: 0 };
    p.cpu += m.cpu.percentCPUUsage;
    // On Windows only the private memory says how much a process really takes.
    p.memoryMb += (m.memory.privateBytes ?? m.memory.workingSetSize) / 1024;
    out.set(name, p);
  }
  return [...out.values()];
}
