import type { PluginRef } from '../core/plugin.ts';
import type { AdapterManifest, Config } from '../core/port.ts';
import { normalizeConfig } from '../core/port.ts';
import { renderText } from '../core/template.ts';
import { untilAborted } from '../engine/abort.ts';
import type { EndpointSpec } from '../engine/endpoint-runtime.ts';
import { Masker } from '../engine/masking.ts';
import type { EndpointEvents, EndpointHandle } from '../engine/types.ts';
import type { Binding, Channel, ConfigRecord, Definitions, Side, TraceMessage } from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';

export interface PoolDeps {
  manifest(protocol: string): AdapterManifest;
  peerConfig(protocol: string, simulatorConfig: Config): Config;
  /** Where the code of a protocol is, when it comes from a plugin. */
  plugin?(protocol: string): PluginRef | undefined;
  resolveSecrets(ids: string[]): Promise<Record<string, string>>;
  create(spec: EndpointSpec, events: EndpointEvents): EndpointHandle;
  /** Messages that belong to nobody who holds the connection. */
  onTrace(messages: TraceMessage[]): void;
  onState(channelId: string, side: Side, state: string, reason: string): void;
  dataDir: string;
}

export interface LeaseRequest {
  channel: Channel;
  binding: Binding;
  side: Side;
  defs: Definitions;
  variables: Record<string, string>;
  /**
   * Connections of our own side are shared only within one scope, such as a single test run, so
   * that everyone receives everything. A simulated system exists once, whoever uses it.
   */
  scope: string;
  /** Messages of the connection, for the holder. */
  onTrace?(messages: TraceMessage[]): void;
  /** How long an unused connection stays open for the next user. */
  lingerMs?: number;
  /** Gives up waiting for the connection. It is closed when nobody else waits for it. */
  signal?: AbortSignal;
  /** Fails when the other side does not answer, also for a protocol that connects only when it is used. */
  probe?: boolean;
}
export interface Lease {
  readonly handle: EndpointHandle;
  release(): Promise<void>;
}

interface Entry {
  channelId: string;
  side: Side;
  scope: string;
  /** Missing until the settings are resolved. */
  handle?: EndpointHandle;
  /** Given up while it was still opening. */
  abandoned: boolean;
  ready: Promise<void>;
  users: number;
  fingerprint: string;
  state: string;
  reason: string;
  listeners: Set<(messages: TraceMessage[]) => void>;
  idle: NodeJS.Timeout | null;
}

/** Shares connections between everything that runs at the same time. */
export class EndpointPool {
  private readonly deps: PoolDeps;
  private readonly entries = new Map<string, Entry>();
  /** Knows every password that was handed to an endpoint. */
  readonly masker = new Masker();
  private readonly closing = new Map<string, Promise<void>>();

  constructor(deps: PoolDeps) {
    this.deps = deps;
  }

  async acquire(request: LeaseRequest): Promise<Lease> {
    const { channel, side } = request;
    const key = side === 'system' ? `${channel.id}|system` : `${channel.id}|peer|${request.scope}`;
    const fingerprint = fingerprintOf(request);
    const existing = this.entries.get(key);
    // A crashed connection cannot come back, so the next user replaces it for everyone who holds it.
    const crashed = existing?.state === 'crashed' ? existing : null;
    let entry: Entry;
    if (existing && !crashed && (existing.fingerprint === fingerprint || existing.users > 0)) {
      if (existing.fingerprint !== fingerprint)
        throw new AppError(
          'endpointBusy',
          `${channel.name} is already open with different settings. Stop what is using it first.`,
        );
      entry = existing;
      entry.users++;
      if (entry.idle) clearTimeout(entry.idle);
      entry.idle = null;
      await this.waitFor(key, entry, request.signal);
    } else {
      // Only kept warm with settings that have changed since.
      if (existing && !crashed) void this.shut(key, existing);
      // Reserved before the first await, so two callers cannot open the same port.
      entry = {
        channelId: channel.id,
        side,
        scope: request.scope,
        users: (crashed?.users ?? 0) + 1,
        fingerprint,
        state: 'opening',
        reason: '',
        abandoned: false,
        listeners: crashed?.listeners ?? new Set(),
        idle: null,
        ready: Promise.resolve(),
      };
      this.entries.set(key, entry);
      entry.ready = this.open(key, entry, request);
      entry.ready.catch(() => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      });
      await this.waitFor(key, entry, request.signal);
    }
    if (request.onTrace) entry.listeners.add(request.onTrace);
    let released = false;
    const { handle } = entry;
    return {
      handle: handle!,
      release: async () => {
        if (released) return;
        released = true;
        if (request.onTrace) entry.listeners.delete(request.onTrace);
        await this.release(key, request.lingerMs ?? 0);
      },
    };
  }

  private async waitFor(key: string, entry: Entry, signal?: AbortSignal): Promise<void> {
    try {
      await (signal ? untilAborted(entry.ready, signal) : entry.ready);
    } catch (e) {
      entry.users--;
      if (!signal?.aborted) throw e;
      if (entry.users === 0) await this.shut(key, entry);
      throw signal.reason;
    }
  }

  private async open(key: string, entry: Entry, request: LeaseRequest): Promise<void> {
    const { channel, side } = request;
    // The port is free only after the previous endpoint has finished closing.
    await this.closing.get(key);
    const spec = await this.spec(channel, request.binding, side, request.defs, request.variables).catch((e) => {
      throw new AppError('connectFailed', `${channel.name}: ${(e as Error).message}`);
    });
    if (entry.abandoned) throw new Error('The connection is closed');
    entry.handle = this.deps.create(request.probe ? { ...spec, probe: true } : spec, {
      trace: (messages) => {
        if (entry.listeners.size === 0) this.deps.onTrace(messages);
        else for (const l of entry.listeners) l(messages);
      },
      state: (state, reason) => {
        entry.state = state;
        entry.reason = reason;
        this.deps.onState(channel.id, side, state, reason);
      },
    });
    try {
      await entry.handle.open();
    } catch (e) {
      throw new AppError('connectFailed', `${channel.name}: ${(e as Error).message}`);
    }
  }

  private async release(key: string, lingerMs: number): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.users--;
    if (entry.users > 0) return;
    if (lingerMs > 0 && entry.state !== 'crashed') {
      entry.idle = setTimeout(() => void this.shut(key, entry), lingerMs);
      entry.idle.unref();
      return;
    }
    await this.shut(key, entry);
  }
  private async shut(key: string, entry: Entry): Promise<void> {
    if (entry.idle) clearTimeout(entry.idle);
    entry.idle = null;
    if (this.entries.get(key) === entry) this.entries.delete(key);
    entry.abandoned = true;
    // Closing while it still opens ends the Worker, so a slow connect cannot hold up a cancelled run.
    const closed = (entry.handle?.close() ?? Promise.resolve()).catch(() => {});
    this.closing.set(key, closed);
    await closed;
    if (this.closing.get(key) === closed) this.closing.delete(key);
  }

  list(): { channelId: string; side: Side; state: string; reason: string; users: number }[] {
    return [...this.entries.values()].map(({ channelId, side, state, reason, users }) => ({
      channelId,
      side,
      state,
      reason,
      users,
    }));
  }
  async closeAll(): Promise<void> {
    const all = [...this.entries];
    await Promise.all(all.map(([key, e]) => this.shut(key, e)));
  }

  /** Resolved settings of a connection, with secrets in place. Also used by the data process. */
  async spec(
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
    const plugin = this.deps.plugin?.(channel.protocol);
    return {
      ...(plugin ? { plugin } : {}),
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
  /** So that saved passwords are hidden before anything connects with them. */
  async learnSecrets(channels: Channel[]): Promise<void> {
    const text = JSON.stringify(channels);
    const ids = new Set([...text.matchAll(/"\$secret":"([^"]+)"/g)].map((m) => m[1]!));
    for (const id of ids)
      await this.deps.resolveSecrets([id]).then(
        (values) => this.masker.add(Object.values(values), []),
        // One that is not on this PC cannot appear in anything it wrote either.
        () => {},
      );
  }
}

/** Two users can share a connection when everything that shapes it is the same. */
function fingerprintOf({ channel, binding, side, defs, variables }: LeaseRequest): string {
  const text = JSON.stringify(channel);
  // Environments differ in many values; only those that the channel mentions matter here.
  const used = Object.entries(variables).filter(([k]) => text.includes(`env.${k}`));
  return JSON.stringify([text, binding, used, side === 'system' ? [defs.schemas, defs.mappings] : defs.schemas]);
}
