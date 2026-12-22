import type { AdapterManifest, Config } from '../core/port.ts';
import { normalizeConfig } from '../core/port.ts';
import { renderText } from '../core/template.ts';
import type { EndpointSpec } from '../engine/endpoint-runtime.ts';
import { Masker } from '../engine/masking.ts';
import type { EndpointEvents, EndpointHandle } from '../engine/types.ts';
import type { Binding, Channel, ConfigRecord, Definitions, Side, TraceMessage } from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';

export interface PoolDeps {
  manifest(protocol: string): AdapterManifest;
  peerConfig(protocol: string, simulatorConfig: Config): Config;
  resolveSecrets(ids: string[]): Promise<Record<string, string>>;
  create(spec: EndpointSpec, events: EndpointEvents): EndpointHandle;
  onTrace(messages: TraceMessage[]): void;
  onState(channelId: string, side: Side, state: string, reason: string): void;
  dataDir: string;
}

interface Entry {
  /** Missing until the settings are resolved. */
  handle?: EndpointHandle;
  /** Given up while it was still opening. */
  abandoned: boolean;
  ready: Promise<void>;
  users: number;
  fingerprint: string;
  state: string;
  reason: string;
}

/** Shares one endpoint between a manually started simulator and a run that uses the same channel. */
export class EndpointPool {
  private readonly deps: PoolDeps;
  private readonly entries = new Map<string, Entry>();
  /** Knows every password that was handed to an endpoint. */
  readonly masker = new Masker();
  private readonly closing = new Map<string, Promise<void>>();

  constructor(deps: PoolDeps) {
    this.deps = deps;
  }

  async acquire(
    channel: Channel,
    binding: Binding,
    side: Side,
    defs: Definitions,
    variables: Record<string, string>,
  ): Promise<EndpointHandle> {
    const key = `${channel.id}|${side}`;
    const fingerprint = JSON.stringify([
      channel,
      binding,
      variables,
      side === 'system' ? [defs.schemas, defs.mappings] : defs.schemas,
    ]);
    const existing = this.entries.get(key);
    // A crashed connection cannot come back, so the next user replaces it for everyone who holds it.
    const crashed = existing?.state === 'crashed' ? existing.users : 0;
    if (existing && crashed === 0) {
      if (existing.fingerprint !== fingerprint)
        throw new AppError(
          'endpointBusy',
          `${channel.name} is already open with different settings. Stop its simulator first.`,
        );
      existing.users++;
      try {
        await existing.ready;
      } catch (e) {
        existing.users--;
        throw e;
      }
      return existing.handle!;
    }
    // Reserved before the first await, so two callers cannot open the same port.
    const entry = { users: crashed + 1, fingerprint, state: 'opening', reason: '', abandoned: false } as Entry;
    this.entries.set(key, entry);
    entry.ready = (async () => {
      // The port is free only after the previous endpoint has finished closing.
      await this.closing.get(key);
      const spec = await this.spec(channel, binding, side, defs, variables);
      if (entry.abandoned) throw new Error('The connection is closed');
      entry.handle = this.deps.create(spec, {
        trace: (messages) => this.deps.onTrace(messages),
        state: (state, reason) => {
          entry.state = state;
          entry.reason = reason;
          this.deps.onState(channel.id, side, state, reason);
        },
      });
      await entry.handle.open();
    })();
    try {
      await entry.ready;
    } catch (e) {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw new AppError('connectFailed', `${channel.name}: ${(e as Error).message}`);
    }
    return entry.handle!;
  }

  async release(channelId: string, side: Side): Promise<void> {
    const key = `${channelId}|${side}`;
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.users--;
    if (entry.users > 0) return;
    this.entries.delete(key);
    entry.abandoned = true;
    // Closing while it still opens ends the Worker, so a slow connect cannot hold up a cancelled run.
    const closed = (entry.handle?.close() ?? Promise.resolve()).catch(() => {});
    this.closing.set(key, closed);
    await closed;
    if (this.closing.get(key) === closed) this.closing.delete(key);
  }

  list(): { channelId: string; side: Side; state: string; reason: string; users: number }[] {
    return [...this.entries].map(([key, e]) => {
      const [channelId, side] = key.split('|') as [string, Side];
      return { channelId, side, state: e.state, reason: e.reason, users: e.users };
    });
  }
  async closeAll(): Promise<void> {
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(all.map((e) => e.handle?.close().catch(() => {})));
  }

  private async spec(
    channel: Channel,
    binding: Binding,
    side: Side,
    defs: Definitions,
    variables: Record<string, string>,
  ): Promise<EndpointSpec> {
    const manifest = this.deps.manifest(channel.protocol);
    const raw = binding === 'real' ? channel.realConfig : channel.virtualConfig;
    if (!raw) throw new Error(`No ${binding} settings`);
    const simulated = binding === 'virtual' && manifest.simulator !== 'none';
    const fields = simulated ? manifest.simulatorFields : manifest.clientFields;
    const { config: resolved, secrets } = await this.resolve(raw, variables);
    const checked = normalizeConfig(fields, resolved);
    if (checked.problems.length > 0) throw new Error(checked.problems.join('; '));
    let config = checked.config;
    if (simulated && side === 'peer') {
      const derived = normalizeConfig(manifest.clientFields, this.deps.peerConfig(channel.protocol, config));
      if (derived.problems.length > 0) throw new Error(derived.problems.join('; '));
      config = derived.config;
    }
    return {
      channel,
      side,
      config,
      secrets,
      schemas: defs.schemas,
      mappings: defs.mappings,
      variables,
      dataDir: this.deps.dataDir,
    };
  }

  private async resolve(
    raw: ConfigRecord,
    variables: Record<string, string>,
  ): Promise<{ config: Config; secrets: string[] }> {
    const ids = Object.values(raw).flatMap((v) => (v !== null && typeof v === 'object' ? [v.$secret] : []));
    const values = ids.length > 0 ? await this.deps.resolveSecrets(ids) : {};
    const config: Config = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v !== null && typeof v === 'object') config[k] = values[v.$secret] ?? null;
      else config[k] = typeof v === 'string' ? renderText(v, { env: variables }) : v;
    }
    const secrets = Object.values(values);
    this.masker.add(
      secrets,
      [config.username, config.user].filter((u) => typeof u === 'string'),
    );
    return { config, secrets };
  }
}
