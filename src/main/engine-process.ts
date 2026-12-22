import { join } from 'node:path';
import { type UtilityProcess, utilityProcess } from 'electron';
import { EVENT_NAMES, type EventName, type Events } from '../shared/ipc.ts';
import { Rpc } from '../shared/rpc.ts';
import type { SecretVault } from './secret-vault.ts';

const MAX_RESTARTS = 3;
const RESTART_WINDOW = 60_000;
const STOP_TIMEOUT = 8000;

type Listener = <K extends EventName>(name: K, data: Events[K]) => void;

/** Starts the engine, passes requests on, and brings it back if it dies. */
export class EngineProcess {
  private readonly dataDir: string;
  private readonly vault: Pick<SecretVault, 'resolve' | 'protect'>;
  private readonly listeners = new Set<Listener>();
  private child: UtilityProcess | null = null;
  private rpc: Rpc | null = null;
  private ready: Promise<void> = Promise.reject(new Error('The engine has not started'));
  private stopping = false;
  private crashes: number[] = [];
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

  start(): Promise<void> {
    const child = utilityProcess.fork(join(import.meta.dirname, 'host.js'), [this.dataDir], {
      serviceName: 'FlowCraft Engine',
      stdio: 'pipe',
    });
    const rpc = new Rpc(child, {
      'secrets.resolve': (items: { id: string; ciphertext: string | null }[]) => this.vault.resolve(items),
      'secrets.seal': (value: string) => this.vault.protect(value),
    });
    this.child = child;
    this.rpc = rpc;
    const note = (chunk: Buffer) => {
      this.log.push(chunk.toString());
      if (this.log.length > 200) this.log.shift();
    };
    child.stdout?.on('data', note);
    child.stderr?.on('data', note);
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
    return this.ready;
  }

  private restart(reason: string) {
    const now = Date.now();
    this.crashes = [...this.crashes.filter((t) => now - t < RESTART_WINDOW), now];
    if (this.crashes.length > MAX_RESTARTS) {
      this.emit('host.status', { state: 'failed', reason });
      return;
    }
    this.emit('host.status', { state: 'restarting', reason });
    void this.start();
  }

  async call<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    await this.ready;
    return this.rpc!.call<T>(method, params, signal);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (!this.child) return;
    await this.rpc?.call('shutdown', null, AbortSignal.timeout(STOP_TIMEOUT)).catch(() => {});
    this.child.kill();
    this.child = null;
  }
}
