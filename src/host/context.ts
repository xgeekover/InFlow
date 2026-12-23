import { join } from 'node:path';
import type { AdapterManifest } from '../core/port.ts';
import type { EventName, Events, Limits } from '../shared/ipc.ts';
import { Settings } from '../shared/ipc.ts';
import type { Definitions, EntityKind, EntityOf, Environment } from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import type { EndpointPool } from './endpoint-pool.ts';
import { ErrorLog } from './errors.ts';
import type { StorageClient } from './storage-client.ts';

/** What every part of the control plane works with. */
export class HostContext {
  readonly storage: StorageClient;
  readonly pool: EndpointPool;
  readonly manifests: AdapterManifest[];
  readonly dataDir: string;
  readonly emit: <K extends EventName>(name: K, data: Events[K]) => void;
  readonly errors: ErrorLog;
  /** Goes up with every change of a definition, so that nothing works with an outdated copy. */
  version = 0;
  private current = Settings.parse({});
  private cached: { version: number; defs: Promise<Definitions> } | null = null;

  constructor(deps: Pick<HostContext, 'storage' | 'pool' | 'manifests' | 'dataDir' | 'emit'>) {
    this.storage = deps.storage;
    this.pool = deps.pool;
    this.manifests = deps.manifests;
    this.dataDir = deps.dataDir;
    this.emit = deps.emit;
    this.errors = new ErrorLog(deps.storage);
  }

  manifest = (protocol: string): AdapterManifest => {
    const m = this.manifests.find((x) => x.protocol === protocol);
    if (!m) throw new AppError('unknownProtocol', `Unknown protocol: ${protocol}`);
    return m;
  };

  definitions(): Promise<Definitions> {
    if (this.cached?.version !== this.version) {
      const { storage } = this;
      const defs = Promise.all([
        storage.list('systems'),
        storage.list('channels'),
        storage.list('schemas'),
        storage.list('interfaces'),
        storage.list('mappings'),
      ]).then(
        ([systems, channels, schemas, interfaces, mappings]) =>
          ({ systems, channels, schemas, interfaces, mappings }) as Definitions,
      );
      this.cached = { version: this.version, defs };
      defs.catch(() => {
        this.cached = null;
      });
    }
    return this.cached!.defs;
  }

  async find<K extends EntityKind>(kind: K, id: string): Promise<EntityOf<K>> {
    const all = (await this.storage.list(kind)) as unknown as EntityOf<K>[];
    const found = all.find((x) => x.id === id);
    if (!found) throw new AppError('notFound', `The ${NAMES[kind]} does not exist`);
    return found;
  }
  async environment(id: string | null): Promise<Environment | null> {
    return id === null ? null : this.find('environments', id);
  }

  get settings(): Settings {
    return this.current;
  }
  get limits(): Limits {
    return this.current.limits;
  }
  get filesRoot(): string {
    return this.current.filesRoot || join(this.dataDir, 'files');
  }
  async loadSettings(): Promise<Settings> {
    const parsed = Settings.safeParse((await this.storage.settings()).app ?? {});
    this.current = parsed.success ? parsed.data : Settings.parse({});
    return this.current;
  }
  async saveSettings(changes: Partial<Settings>): Promise<Settings> {
    const next = Settings.parse({ ...this.current, ...changes });
    await this.storage.setSetting('app', next);
    this.current = next;
    this.emit('settings.changed', next);
    return next;
  }
}

const NAMES: Record<EntityKind, string> = {
  systems: 'system',
  channels: 'channel',
  schemas: 'message format',
  interfaces: 'interface',
  mappings: 'mapping',
  environments: 'environment',
  scenarios: 'scenario',
  workflows: 'workflow',
  pipelines: 'stream',
  lines: 'line',
  loadTests: 'load test',
};
