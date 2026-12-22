import { randomUUID } from 'node:crypto';
import { createCodec } from '../core/codec.ts';
import { validateScenario } from '../core/graph.ts';
import { applyMapping } from '../core/mapping.ts';
import type { AdapterManifest, Config } from '../core/port.ts';
import { encodeWithSchema, validateMessage } from '../core/schema.ts';
import type { EventName, Events, RequestName, Responses, RunSnapshot } from '../shared/ipc.ts';
import { Settings } from '../shared/ipc.ts';
import type {
  Channel,
  Definitions,
  EntityKind,
  EntityOf,
  Environment,
  Scenario,
  TraceMessage,
} from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import { analyzeRun, draftScenario } from './ai/assistant.ts';
import { createProvider } from './ai/provider.ts';
import { EndpointPool } from './endpoint-pool.ts';
import { writeReport } from './report/writer.ts';
import { maskedTrace, RunSession } from './run-session.ts';
import { SAMPLE } from './sample.ts';
import type { StorageClient } from './storage-client.ts';
import { WorkerEndpoint } from './worker-endpoint.ts';

const LIVE_LIMIT = 500;
const PROBE = '#test';
const LIVE_PAYLOAD = 4000;

/** The live list is only looked at, so large bodies are cut before they are kept. */
function shortened(m: TraceMessage): TraceMessage {
  if (m.size <= LIVE_PAYLOAD) return m;
  const text = typeof m.payload === 'string' ? m.payload : JSON.stringify(m.payload);
  return { ...m, payload: `${text.slice(0, LIVE_PAYLOAD)}… (${m.size})` };
}

export interface ControlPlaneDeps {
  storage: StorageClient;
  manifests: AdapterManifest[];
  peerConfig(protocol: string, simulatorConfig: Config): Config;
  /** Decryption happens in Main, which alone can reach the OS key store. */
  resolveSecrets(items: { id: string; ciphertext: string | null }[]): Promise<Record<string, string>>;
  emit<K extends EventName>(name: K, data: Events[K]): void;
  dataDir: string;
}

type HostRequest = Exclude<RequestName, 'secret.save' | 'secret.status' | 'report.export'>;

/** Use cases of the app. Runs in the engine process, away from the UI. */
export class ControlPlane {
  private readonly deps: ControlPlaneDeps;
  private readonly pool: EndpointPool;
  private readonly manual = new Set<string>();
  private readonly live: TraceMessage[] = [];
  private session: RunSession | null = null;
  private finished: Promise<void> = Promise.resolve();

  constructor(deps: ControlPlaneDeps) {
    this.deps = deps;
    this.pool = new EndpointPool({
      manifest: (p) => this.manifest(p),
      peerConfig: deps.peerConfig,
      resolveSecrets: (ids) => this.secrets(ids),
      create: (spec, events) => new WorkerEndpoint(spec, events),
      onTrace: (messages) => {
        const session = this.session;
        const mine = session ? messages.filter((m) => session.uses(m.channelId)) : [];
        if (mine.length > 0) session!.onTrace(mine);
        if (mine.length < messages.length) {
          this.live.push(
            ...messages
              .filter((m) => !m.runId && !m.channelId.endsWith(PROBE))
              .map((m) => shortened(maskedTrace(m, this.pool.masker))),
          );
          if (this.live.length > LIVE_LIMIT) this.live.splice(0, this.live.length - LIVE_LIMIT);
        }
      },
      onState: (channelId, side, state, reason) => deps.emit('endpoint.status', { channelId, side, state, reason }),
      dataDir: deps.dataDir,
    });
  }

  async start(): Promise<void> {
    await this.deps.storage.abortStaleRuns();
    await this.dropUnusedSecrets();
  }
  async stop(): Promise<void> {
    this.session?.cancel();
    await this.finished;
    await this.pool.closeAll();
  }

  private manifest(protocol: string): AdapterManifest {
    const m = this.deps.manifests.find((x) => x.protocol === protocol);
    if (!m) throw new AppError('unknownProtocol', `Unknown protocol: ${protocol}`);
    return m;
  }
  private async definitions(): Promise<Definitions> {
    const { storage } = this.deps;
    const [systems, channels, schemas, interfaces, mappings] = await Promise.all([
      storage.list('systems'),
      storage.list('channels'),
      storage.list('schemas'),
      storage.list('interfaces'),
      storage.list('mappings'),
    ]);
    return { systems, channels, schemas, interfaces, mappings } as Definitions;
  }
  private async environment(id: string | null): Promise<Environment | null> {
    if (id === null) return null;
    const found = ((await this.deps.storage.list('environments')) as Environment[]).find((e) => e.id === id);
    if (!found) throw new AppError('notFound', 'The environment does not exist');
    return found;
  }

  private async secrets(ids: string[]): Promise<Record<string, string>> {
    const stored = new Map((await this.deps.storage.secretsOf(ids)).map((s) => [s.id, s.ciphertext]));
    const values = await this.deps.resolveSecrets(ids.map((id) => ({ id, ciphertext: stored.get(id) ?? null })));
    if (ids.some((id) => values[id] === undefined))
      throw new AppError('secretMissing', 'A saved password is not available on this PC. Enter it again.');
    return values;
  }
  private async dropUnusedSecrets() {
    const ids = await this.deps.storage.secretIds();
    if (ids.length === 0) return;
    const text = JSON.stringify([await this.deps.storage.list('channels'), await this.deps.storage.settings()]);
    for (const id of ids) if (!text.includes(id)) await this.deps.storage.removeSecret(id);
  }

  async settings(): Promise<Settings> {
    const stored = (await this.deps.storage.settings()).app;
    const parsed = Settings.safeParse(stored ?? {});
    return parsed.success ? parsed.data : Settings.parse({});
  }

  // ---- requests ----------------------------------------------------------------------------

  readonly handlers: { [K in HostRequest]: (input: never, signal: AbortSignal) => Promise<Responses[K]> } = {
    'catalog.manifests': async () => this.deps.manifests,
    'entity.list': async ({ kind }: { kind: EntityKind }) =>
      this.deps.storage.list(kind) as Promise<EntityOf<EntityKind>[]>,
    'entity.save': async ({ kind, value }: { kind: EntityKind; value: EntityOf<EntityKind> }) => {
      if (kind === 'channels') this.manifest((value as Channel).protocol);
      return this.deps.storage.save(kind, value) as Promise<EntityOf<EntityKind>>;
    },
    'entity.remove': async ({ kind, id }: { kind: EntityKind; id: string }) => {
      await this.deps.storage.remove(kind, id);
      return null;
    },
    'scenario.validate': async ({ scenario, environmentId }: { scenario: Scenario; environmentId: string | null }) =>
      validateScenario(scenario, await this.definitions(), await this.environment(environmentId), this.deps.manifests),
    'mapping.preview': async ({ mapping, input }: { mapping: EntityOf<'mappings'>; input: string }) => {
      try {
        const output = applyMapping(mapping, JSON.parse(input));
        const target = mapping.targetSchemaId
          ? (await this.definitions()).schemas.find((s) => s.id === mapping.targetSchemaId)
          : undefined;
        return { output: JSON.stringify(output, null, 2), problems: target ? validateMessage(target, output) : [] };
      } catch (e) {
        return { output: '', problems: [(e as Error).message] };
      }
    },
    'schema.preview': async ({ schema, input }: { schema: EntityOf<'schemas'>; input: string }) => {
      try {
        const codec = createCodec(
          { format: schema.format === 'json' ? 'json' : 'schema', schemaId: schema.id, encoding: 'utf8' },
          [schema],
        );
        // JSON typed into a fixed-length schema shows the text that would be sent.
        if (schema.format !== 'json' && /^\s*\{/.test(input))
          return {
            output: encodeWithSchema(schema, JSON.parse(input)),
            problems: validateMessage(schema, JSON.parse(input)),
          };
        const message = codec.decode(Buffer.from(input));
        return { output: JSON.stringify(message, null, 2), problems: validateMessage(schema, message) };
      } catch (e) {
        return { output: '', problems: [(e as Error).message] };
      }
    },
    'channel.test': async ({
      channel,
      binding,
      environmentId,
    }: {
      channel: Channel;
      binding: 'real' | 'virtual';
      environmentId: string | null;
    }) => {
      const t0 = performance.now();
      const variables = (await this.environment(environmentId))?.variables ?? {};
      const defs = await this.definitions();
      // A separate ID keeps the test away from an endpoint that is already in use.
      const probe = { ...channel, id: `${channel.id.slice(0, 50)}${PROBE}` };
      const simulated = binding === 'virtual' && this.manifest(channel.protocol).simulator !== 'none';
      const running = this.pool.list().some((e) => e.channelId === channel.id && e.side === 'system');
      const held: ('system' | 'peer')[] = [];
      try {
        if (simulated && !running) {
          await this.pool.acquire(probe, binding, 'system', defs, variables);
          held.push('system');
        }
        await this.pool.acquire(probe, binding, 'peer', defs, variables);
        held.push('peer');
        return { ok: true, message: '', durationMs: performance.now() - t0 };
      } catch (e) {
        return { ok: false, message: (e as Error).message, durationMs: performance.now() - t0 };
      } finally {
        for (const side of held.reverse()) await this.pool.release(probe.id, side);
      }
    },

    'simulator.start': async ({ channelId, environmentId }: { channelId: string; environmentId: string | null }) => {
      if (this.manual.has(channelId)) return null;
      const defs = await this.definitions();
      const channel = defs.channels.find((c) => c.id === channelId);
      if (!channel) throw new AppError('notFound', 'The channel does not exist');
      if (this.manifest(channel.protocol).simulator === 'none')
        throw new AppError('noSimulator', 'This protocol has no simulator');
      this.manual.add(channelId);
      try {
        const variables = (await this.environment(environmentId))?.variables ?? {};
        await this.pool.acquire(channel, 'virtual', 'system', defs, variables);
      } catch (e) {
        this.manual.delete(channelId);
        throw e;
      }
      return null;
    },
    'simulator.stop': async ({ channelId }: { channelId: string }) => {
      if (this.manual.delete(channelId)) await this.pool.release(channelId, 'system');
      return null;
    },
    'simulator.list': async () =>
      this.pool
        .list()
        .filter((e) => e.side === 'system')
        .map((e) => ({
          channelId: e.channelId,
          state: e.state,
          reason: e.reason,
          inUse: e.users > (this.manual.has(e.channelId) ? 1 : 0),
        })),

    'run.start': async ({ scenarioId, environmentId }: { scenarioId: string; environmentId: string }) =>
      this.startRun(scenarioId, environmentId),
    'run.cancel': async ({ runId }: { runId: string }) => {
      if (this.session?.runId === runId) this.session.cancel();
      return null;
    },
    'run.list': async ({ limit, offset }: { limit: number; offset: number }) => this.deps.storage.runs(limit, offset),
    'run.get': async ({ runId }: { runId: string }) => (await this.deps.storage.run(runId)) as Responses['run.get'],
    'run.steps': async (q: Parameters<StorageClient['steps']>[0]) => this.deps.storage.steps(q),
    'run.remove': async ({ runId }: { runId: string }) => {
      await this.deps.storage.removeRun(runId);
      return null;
    },
    'trace.query': async (q: Parameters<StorageClient['traces']>[0]) => this.deps.storage.traces(q),
    'trace.flows': async ({ runId, limit }: { runId: string; limit: number }) => this.deps.storage.flows(runId, limit),
    'trace.live': async () => [...this.live],

    'secret.remove': async ({ id }: { id: string }) => {
      await this.deps.storage.removeSecret(id);
      return null;
    },
    'settings.get': async () => this.settings(),
    'settings.set': async (changes: Partial<Settings>) => {
      const next = Settings.parse({ ...(await this.settings()), ...changes });
      await this.deps.storage.setSetting('app', next);
      return next;
    },
    'ai.models': async (_: null, signal: AbortSignal) => {
      const { ai } = await this.settings();
      return createProvider(ai, await this.aiKey(ai.secretId)).models(signal);
    },
    'ai.analyzeRun': async ({ runId, language }: { runId: string; language: 'ko' | 'en' }, signal: AbortSignal) => {
      const { ai } = await this.settings();
      const { run, snapshot } = await this.deps.storage.run(runId);
      const failed = await this.deps.storage.steps({ runId, status: 'failed', limit: 20, offset: 0 });
      const problems = await this.deps.storage.traces({ runId, onlyProblems: true, limit: 20, offset: 0 });
      return {
        text: await analyzeRun(
          ai,
          await this.aiKey(ai.secretId),
          { run, snapshot: snapshot as RunSnapshot, failed: failed.items, problems: problems.items },
          language,
          signal,
        ),
      };
    },
    'ai.draftScenario': async (
      { prompt, language }: { prompt: string; language: 'ko' | 'en' },
      signal: AbortSignal,
    ) => {
      const { ai } = await this.settings();
      const defs = await this.definitions();
      const scenario = await draftScenario(
        ai,
        await this.aiKey(ai.secretId),
        prompt,
        defs,
        this.deps.manifests,
        language,
        signal,
      );
      return { scenario, issues: validateScenario(scenario, defs, null, this.deps.manifests) };
    },
    'sample.install': async () => {
      for (const [kind, items] of SAMPLE) for (const item of items) await this.deps.storage.save(kind, item as never);
      return { scenarioIds: SAMPLE.find(([k]) => k === 'scenarios')![1].map((s) => s.id) };
    },
  };

  private async aiKey(secretId: string | null): Promise<string> {
    return secretId ? ((await this.secrets([secretId]))[secretId] ?? '') : '';
  }

  /** Main asks for the path first, so this is not part of the UI's request list. */
  async exportReport(runId: string, format: 'html' | 'xlsx', language: 'ko' | 'en', path: string): Promise<void> {
    const { run, snapshot } = await this.deps.storage.run(runId);
    await writeReport(this.deps.storage, run, snapshot as RunSnapshot, format, language, path);
  }

  private async startRun(scenarioId: string, environmentId: string): Promise<{ runId: string }> {
    if (this.session) throw new AppError('busy', 'Another run is in progress');
    const defs = await this.definitions();
    const scenario = ((await this.deps.storage.list('scenarios')) as Scenario[]).find((s) => s.id === scenarioId);
    if (!scenario) throw new AppError('notFound', 'The scenario does not exist');
    const environment = (await this.environment(environmentId))!;
    const issues = validateScenario(scenario, defs, environment, this.deps.manifests).filter(
      (i) => i.severity === 'error',
    );
    if (issues.length > 0)
      throw new AppError('invalidScenario', 'The scenario has problems that must be fixed first', issues);
    // Checked again: another request may have started a run while the definitions were loading.
    if (this.session) throw new AppError('busy', 'Another run is in progress');

    const runId = randomUUID();
    const session = new RunSession({
      runId,
      scenario,
      environment,
      defs,
      manifest: (p) => this.manifest(p),
      pool: this.pool,
      storage: this.deps.storage,
      progress: (e) => this.deps.emit('run.progress', e),
    });
    this.session = session;
    try {
      const snapshot: RunSnapshot = { scenario, environment, defs };
      await this.deps.storage.createRun(
        {
          id: runId,
          scenarioId,
          scenarioName: scenario.name,
          environmentId,
          environmentName: environment.name,
          mode: environment.mode,
          status: 'running',
          startedAt: Date.now(),
          finishedAt: null,
          summary: null,
        },
        snapshot,
      );
    } catch (e) {
      this.session = null;
      throw e;
    }
    this.finished = session
      .run()
      .catch((e) => ({ status: 'failed' as const, error: (e as Error).message }))
      .then((r) => {
        this.session = null;
        this.deps.emit('run.finished', { runId, status: r.status, error: r.error });
      });
    return { runId };
  }
}
