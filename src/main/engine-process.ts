import { join } from 'node:path';
import { app, MessageChannelMain, type UtilityProcess, utilityProcess } from 'electron';
import { EVENT_NAMES, type EventName, type Events, type ProcessView } from '../shared/ipc.ts';
import { Rpc } from '../shared/rpc.ts';
import type { SecretVault } from './secret-vault.ts';

const MAX_RESTARTS = 3;
const RESTART_WINDOW = 60_000;
const STOP_TIMEOUT = 15_000;
/** The processes beside the engine may come back as often as they like, but not in a tight circle. */
const SIDE_WAITS = [0, 1000, 5000, 15_000];
const METRICS_MS = 1000;
const ENGINE = 'InLoop Engine';
/** What does the heavy work, by the file that is started. */
const SIDES = { data: 'InLoop Data', runs: 'InLoop Runs' } as const;
type SideName = keyof typeof SIDES;
interface Side {
  child: UtilityProcess | null;
  crashes: number[];
  timer: NodeJS.Timeout | null;
}

type Listener = <K extends EventName>(name: K, data: Events[K]) => void;

/**
 * Starts the engine and, beside it, a process for streams, lines and load tests and one for
 * scenarios and workflows. Passes requests on, and brings back whichever of them dies. Those
 * beside the engine never take it with them.
 */
export class EngineProcess {
  private readonly args: string[];
  private readonly vault: Pick<SecretVault, 'resolve' | 'protect'>;
  private readonly listeners = new Set<Listener>();
  private child: UtilityProcess | null = null;
  private readonly sides: Record<SideName, Side> = {
    data: { child: null, crashes: [], timer: null },
    runs: { child: null, crashes: [], timer: null },
  };
  private rpc: Rpc | null = null;
  private ready: Promise<void> = Promise.reject(new Error('The engine has not started'));
  private stopping = false;
  private crashes: number[] = [];
  private metrics: NodeJS.Timeout | null = null;
  /** The last lines the engine printed, for the self-check report. */
  readonly log: string[] = [];
  /** The data of version 1 is there but could not be taken over. */
  oldDataLeft: (reason: string) => void = () => {};

  /** `args`: the data directory, the database of version 1 (or nothing) and the language for a first start. */
  constructor(args: string[], vault: Pick<SecretVault, 'resolve' | 'protect'>) {
    this.args = args;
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
    const child = this.fork('host.js', ENGINE, this.args);
    const rpc = new Rpc(child, {
      'secrets.resolve': (items: { id: string; ciphertext: string | null }[]) => this.vault.resolve(items),
      'secrets.seal': (value: string) => this.vault.protect(value),
    });
    this.child = child;
    this.rpc = rpc;
    child.on('message', (m) => rpc.receive(m));
    rpc.on<string>('oldDataLeft', (reason) => this.oldDataLeft(reason));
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
    this.startSide('data');
    this.startSide('runs');
    this.metrics ??= setInterval(() => this.rpc?.emit('processes', processes()), METRICS_MS);
    return this.ready;
  }

  private startSide(name: SideName) {
    const side = this.sides[name];
    if (side.timer) clearTimeout(side.timer);
    side.timer = null;
    const child = this.fork(`${name}.js`, SIDES[name], []);
    side.child = child;
    // The two talk to each other directly, so events at stream speed never pass through Main.
    const { port1, port2 } = new MessageChannelMain();
    this.child?.postMessage(name, [port1]);
    child.postMessage(null, [port2]);
    child.on('exit', () => {
      if (side.child !== child || this.stopping) return;
      side.child = null;
      const now = Date.now();
      side.crashes = [...side.crashes.filter((t) => now - t < RESTART_WINDOW), now];
      const wait = SIDE_WAITS[Math.min(side.crashes.length, SIDE_WAITS.length) - 1]!;
      side.timer = setTimeout(() => this.startSide(name), wait);
    });
  }
  /** Ends a process beside the engine as a crash would. For the check of a build. */
  crash(name: SideName) {
    this.sides[name].child?.kill();
  }

  private restart(reason: string) {
    // Without the engine nobody controls what runs over there.
    this.endSides();
    const now = Date.now();
    this.crashes = [...this.crashes.filter((t) => now - t < RESTART_WINDOW), now];
    if (this.crashes.length > MAX_RESTARTS) {
      this.emit('host.status', { state: 'failed', reason });
      return;
    }
    this.emit('host.status', { state: 'restarting', reason });
    void this.start();
  }
  private endSides() {
    for (const side of Object.values(this.sides)) {
      if (side.timer) clearTimeout(side.timer);
      side.timer = null;
      const { child } = side;
      side.child = null;
      child?.kill();
    }
  }

  async call<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    await this.ready;
    return this.rpc!.call<T>(method, params, signal);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.metrics) clearInterval(this.metrics);
    if (!this.child) return;
    // Streams finish what they have read, so this comes before their process goes.
    await this.rpc?.call('shutdown', null, AbortSignal.timeout(STOP_TIMEOUT)).catch(() => {});
    this.child.kill();
    this.child = null;
    this.endSides();
  }
}

function processes(): ProcessView[] {
  const known: Record<string, string> = { Browser: 'main', Tab: 'ui', [ENGINE]: 'engine' };
  for (const [name, service] of Object.entries(SIDES)) known[service] = name;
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
