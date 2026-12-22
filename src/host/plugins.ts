import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from '../adapters/plugin.ts';
import { manifestOf, PLUGIN_NAME, PluginFile, type PluginRef, pluginPeer, protocolOf } from '../core/plugin.ts';
import type { AdapterManifest, Config } from '../core/port.ts';
import type { PluginInfo } from '../shared/ipc.ts';
import { AppError } from '../shared/rpc.ts';
import type { StorageClient } from './storage-client.ts';

interface Installed {
  name: string;
  enabled: boolean;
  /** Of the description and of the code, as they were when the user agreed to them. */
  manifestSha: string;
  codeSha: string;
}
const MAX_BYTES = 20 * 1024 * 1024;
const SETTING = 'plugins';

/**
 * Adapters from outside. Their code can do whatever the app can, so nothing is loaded that was not
 * chosen in a dialog, and nothing that has changed on the disk since.
 */
export class Plugins {
  private readonly dir: string;
  private readonly storage: StorageClient;
  private readonly manifests: AdapterManifest[];
  private installed: Installed[] = [];
  private readonly active = new Map<string, { file: PluginFile; ref: PluginRef }>();
  private readonly problems = new Map<string, string>();

  /** `manifests` is the list everybody looks at; what is switched on is added to it. */
  constructor(dataDir: string, storage: StorageClient, manifests: AdapterManifest[]) {
    this.dir = join(dataDir, 'plugins');
    this.storage = storage;
    this.manifests = manifests;
  }

  async start() {
    this.installed = ((await this.storage.settings())[SETTING] as Installed[] | undefined) ?? [];
    for (const p of this.installed) if (p.enabled) this.activate(p);
  }
  private save() {
    return this.storage.setSetting(SETTING, this.installed);
  }

  private read(folder: string): { file: PluginFile; manifestSha: string; codeSha: string } {
    const path = join(folder, 'plugin.json');
    if (!existsSync(path)) throw new AppError('invalidPlugin', 'The folder has no plugin.json');
    const text = readFileSync(path);
    let raw: unknown;
    try {
      raw = JSON.parse(text.toString('utf8'));
    } catch (e) {
      throw new AppError('invalidPlugin', `plugin.json is not valid JSON: ${(e as Error).message}`);
    }
    const parsed = PluginFile.safeParse(raw);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new AppError('invalidPlugin', `plugin.json: ${issue!.path.join('.')} ${issue!.message}`);
    }
    const code = join(folder, parsed.data.entry);
    if (!existsSync(code)) throw new AppError('invalidPlugin', `The folder has no ${parsed.data.entry}`);
    if (statSync(code).size > MAX_BYTES) throw new AppError('invalidPlugin', 'The code is larger than 20 MB');
    return { file: parsed.data, manifestSha: digest(text), codeSha: digest(readFileSync(code)) };
  }

  private activate(p: Installed) {
    const folder = join(this.dir, p.name);
    try {
      const { file, manifestSha, codeSha } = this.read(folder);
      if (manifestSha !== p.manifestSha || codeSha !== p.codeSha)
        throw new AppError('invalidPlugin', 'The files have changed since they were installed. Install it again.');
      const manifest = manifestOf(file);
      this.active.set(manifest.protocol, {
        file,
        ref: { file: join(folder, file.entry), sha256: codeSha, manifest },
      });
      this.manifests.push(manifest);
      this.problems.delete(p.name);
    } catch (e) {
      this.problems.set(p.name, (e as Error).message);
    }
  }
  private deactivate(name: string) {
    this.active.delete(protocolOf(name));
    const at = this.manifests.findIndex((m) => m.protocol === protocolOf(name));
    if (at >= 0) this.manifests.splice(at, 1);
    this.problems.delete(name);
  }

  /** Copies it here and leaves it switched off. Main has shown the user what it is. */
  async install(from: string): Promise<PluginInfo> {
    const { file, manifestSha, codeSha } = this.read(from);
    const next = join(this.dir, `.${file.name}.new`);
    rmSync(next, { recursive: true, force: true });
    mkdirSync(next, { recursive: true });
    // Nothing else of the folder is taken along.
    for (const name of ['plugin.json', file.entry]) cpSync(join(from, name), join(next, name), { dereference: true });
    this.deactivate(file.name);
    rmSync(join(this.dir, file.name), { recursive: true, force: true });
    renameSync(next, join(this.dir, file.name));
    this.installed = [
      ...this.installed.filter((p) => p.name !== file.name),
      { name: file.name, enabled: false, manifestSha, codeSha },
    ];
    await this.save();
    return this.list().find((p) => p.name === file.name)!;
  }
  async enable(name: string, on: boolean): Promise<void> {
    const p = this.find(name);
    this.deactivate(name);
    if (on) this.activate(p);
    const problem = this.problems.get(name);
    p.enabled = on && problem === undefined;
    await this.save();
    if (problem !== undefined) throw new AppError('invalidPlugin', problem);
  }
  async remove(name: string): Promise<void> {
    this.find(name);
    this.deactivate(name);
    rmSync(join(this.dir, name), { recursive: true, force: true });
    this.installed = this.installed.filter((p) => p.name !== name);
    await this.save();
  }
  private find(name: string): Installed {
    const p = PLUGIN_NAME.test(name) ? this.installed.find((x) => x.name === name) : undefined;
    if (!p) throw new AppError('notFound', 'The plugin does not exist');
    return p;
  }

  list(): PluginInfo[] {
    return this.installed.map((p) => {
      const known = this.active.get(protocolOf(p.name));
      let file = known?.file;
      let problem = this.problems.get(p.name) ?? '';
      try {
        file ??= this.read(join(this.dir, p.name)).file;
      } catch (e) {
        problem ||= (e as Error).message;
      }
      return {
        name: p.name,
        protocol: protocolOf(p.name),
        enabled: known !== undefined,
        version: file?.version ?? '',
        label: file?.label ?? p.name,
        description: file?.description ?? '',
        author: file?.author ?? '',
        operations: file?.adapter.operations.map((o) => o.name) ?? [],
        problem,
      };
    });
  }

  ref(protocol: string): PluginRef | undefined {
    return this.active.get(protocol)?.ref;
  }
  peer(protocol: string, simulator: Config): Config | null {
    const known = this.active.get(protocol);
    return known ? pluginPeer(known.file, simulator) : null;
  }
}
