import { mkdirSync } from 'node:fs';
import { createCodec } from '../core/codec.ts';
import { type Startable, validateFlow, validatePipeline } from '../core/graph.ts';
import { applyMapping } from '../core/mapping.ts';
import type { AdapterManifest, Config } from '../core/port.ts';
import { encodeWithSchema, validateMessage } from '../core/schema.ts';
import { untilAborted } from '../engine/abort.ts';
import { NO_SERVICES, type Services } from '../engine/services.ts';
import type {
  EventName,
  Events,
  Language,
  ProcessView,
  RequestName,
  Responses,
  RunSnapshot,
  Settings,
} from '../shared/ipc.ts';
import {
  type Channel,
  type Definitions,
  type EntityKind,
  type EntityOf,
  type Environment,
  type FaultSpec,
  type GraphType,
  type Pipeline,
  RUN_KINDS,
  type Scenario,
  type Schedule,
  type TraceMessage,
  type Workflow,
} from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import { analyzeRun, draftFlow } from './ai/assistant.ts';
import { createProvider } from './ai/provider.ts';
import { HostContext } from './context.ts';
import type { DataEvents } from './data-plane.ts';
import { EndpointPool, type Lease } from './endpoint-pool.ts';
import { type Spawn, spawnHere } from './exec-spawn.ts';
import { dedicated, SharedWorkers } from './executor.ts';
import type { DataLink } from './jobs.ts';
import { Lines } from './lines.ts';
import { Loads } from './loads.ts';
import { Monitor } from './monitor.ts';
import { Plugins } from './plugins.ts';
import { writeReport } from './report/writer.ts';
import { maskedTrace } from './run-session.ts';
import { sample } from './sample.ts';
import { ScenarioRuns } from './scenarios.ts';
import { nextTimes, Schedules } from './schedules.ts';
import { openStateCipher, STATE_KEY } from './state-key.ts';
import type { StorageClient } from './storage-client.ts';
import { Streams } from './streams.ts';
import { WorkerEndpoint } from './worker-endpoint.ts';
import { WorkflowRuntime } from './workflows.ts';

const LIVE_LIMIT = 500;
const PROBE = '#test';
const LIVE_PAYLOAD = 4000;
const TIDY_MS = 10 * 60_000;

const split = (id: string): [string, string] => {
  const cut = id.indexOf(':');
  return [id.slice(0, cut), id.slice(cut + 1)];
};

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
  /** Null when this PC has no key store. */
  sealSecret(value: string): Promise<string | null>;
  emit<K extends EventName>(name: K, data: Events[K]): void;
  /** Connects to the process that runs streams, lines and load tests. */
  data(events: DataEvents): DataLink;
  /** Where the Workers for scenarios and workflows are started. In this process when left out. */
  spawn?: Spawn;
  dataDir: string;
  /** For the first start with new data. Later only the user changes the language. */
  firstLanguage?: Language | null;
}

type HostRequest = Exclude<
  RequestName,
  'secret.save' | 'secret.status' | 'report.export' | 'plugin.install' | 'files.choose'
>;

/** Use cases of the app. Runs in the engine process, away from the UI. */
export class ControlPlane {
  private readonly deps: ControlPlaneDeps;
  private readonly ctx: HostContext;
  private readonly pool: EndpointPool;
  private readonly manual = new Map<string, Promise<Lease>>();
  private readonly live: TraceMessage[] = [];
  private readonly scenarios: ScenarioRuns;
  private readonly workers: SharedWorkers;
  private workflows!: WorkflowRuntime;
  private schedules!: Schedules;
  private readonly manifests: AdapterManifest[];
  readonly plugins: Plugins;
  private readonly streams: Streams;
  private readonly lines: Lines;
  private readonly loads: Loads;
  private readonly monitor: Monitor;
  private watched: string | null = null;
  private tidying: NodeJS.Timeout | null = null;

  constructor(deps: ControlPlaneDeps) {
    this.deps = deps;
    this.manifests = [...deps.manifests];
    this.plugins = new Plugins(deps.dataDir, deps.storage, this.manifests);
    this.pool = new EndpointPool({
      manifest: (p) => this.ctx.manifest(p),
      peerConfig: (p, c) => this.plugins.peer(p, c) ?? deps.peerConfig(p, c),
      plugin: (p) => this.plugins.ref(p),
      resolveSecrets: (ids) => this.secrets(ids),
      create: (spec, events) => new WorkerEndpoint(spec, events),
      onTrace: (messages) => this.show(messages),
      onState: (channelId, side, state, reason) => deps.emit('endpoint.status', { channelId, side, state, reason }),
      dataDir: deps.dataDir,
    });
    this.ctx = new HostContext({
      storage: deps.storage,
      pool: this.pool,
      manifests: this.manifests,
      dataDir: deps.dataDir,
      emit: (name, data) => {
        // Hundreds of workflows can run at once; only the one on the screen reports every step.
        const progress = name === 'run.progress' ? (data as Events['run.progress']) : null;
        if (progress && this.workflows.has(progress.runId) && progress.runId !== this.watched) return;
        deps.emit(name, data);
      },
    });
    const { ctx } = this;
    const flows = (memoryMb: number) => ({ filesRoot: ctx.filesRoot, memoryMb });
    const spawn = this.deps.spawn ?? spawnHere;
    this.workers = new SharedWorkers(spawn, () => ({
      ...flows(ctx.limits.workflowMemoryMb),
      workers: ctx.limits.workflowWorkers,
    }));
    this.scenarios = new ScenarioRuns(
      ctx,
      dedicated(spawn, () => flows(ctx.limits.scenarioMemoryMb)),
      (runId, environmentId) => this.services(runId, environmentId),
      async (runId) => {
        // A test that ends early must not leave its streams and lines running.
        await this.lines.release(runId);
        await this.streams.release(runId);
      },
      () => this.startable(),
    );
    const data = deps.data(this.router);
    this.streams = new Streams(ctx, data, async (requests, signal) => {
      await this.workflows.startMany(requests, signal);
    });
    this.lines = new Lines(ctx, data);
    this.loads = new Loads(
      ctx,
      data,
      async (workflowId, input, origin) => (await this.workflows.start({ workflowId, input, origin })).done,
    );
    this.monitor = new Monitor(ctx, {
      scenarios: () => this.scenarios.counts,
      workflows: () => this.workflows?.load ?? { active: 0, waiting: 0, started: 0, passed: 0, failed: 0 },
      streams: () => this.streams.list(),
      lines: () => this.lines.list(),
      loads: () => this.loads.list(),
      endpoints: () => this.pool.list().length,
      tick: () => {
        this.streams.tick();
        this.loads.tick();
      },
    });
  }

  /** Reports from the data process go to the engine that the job belongs to. */
  private readonly router: DataEvents = {
    report: (id, name, data) => {
      const [type, own] = split(id);
      if (type === 'pipeline') this.streams.report(own, name, data);
      else if (type === 'line') this.lines.report(own, name, data);
      else this.loads.report(own, name, data);
    },
    state: (id, state, reason, restarts) => {
      const [type, own] = split(id);
      if (type === 'pipeline') this.streams.state(own, state, reason, restarts);
      else if (type === 'line') this.lines.state(own, state, reason);
      else this.loads.state(own, state, reason);
    },
    ask: (id, method, params, signal) => {
      const [type, own] = split(id);
      if (type === 'pipeline') return this.streams.ask(own, method, params, signal);
      if (type === 'line') return this.lines.ask(own, method, params, signal);
      return this.loads.ask(own, method, params);
    },
  };
  setProcesses(processes: ProcessView[]) {
    this.monitor.setProcesses(processes);
  }

  async start(): Promise<void> {
    const { storage, dataDir } = this.deps;
    mkdirSync(dataDir, { recursive: true });
    await this.ctx.loadSettings();
    if (this.deps.firstLanguage) await this.ctx.saveSettings({ language: this.deps.firstLanguage });
    await this.plugins.start();
    for (const { id: runId, kind, scenarioId: id, scenarioName: name } of await storage.abortStaleRuns()) {
      this.ctx.errors.add({ kind, id, name, runId }, 'The app ended while this was running');
      this.ctx.errors.ended({ kind, id, name }, 'aborted');
    }
    const cipher = await openStateCipher(dataDir, {
      load: async () => {
        const [stored] = await storage.secretsOf([STATE_KEY]);
        return stored ? ((await this.deps.resolveSecrets([stored]))[STATE_KEY] ?? null) : null;
      },
      store: async (value) => {
        const ciphertext = await this.deps.sealSecret(value);
        if (ciphertext === null) return false;
        await storage.saveSecret(STATE_KEY, 'state', ciphertext);
        return true;
      },
    });
    this.workflows = new WorkflowRuntime(
      this.ctx,
      this.workers,
      dedicated(this.deps.spawn ?? spawnHere, () => ({
        filesRoot: this.ctx.filesRoot,
        memoryMb: this.ctx.limits.workflowMemoryMb,
      })),
      cipher,
    );
    this.schedules = new Schedules(this.ctx, this.workflows);
    await this.dropUnusedSecrets();
    await this.workflows.recover();
    await this.schedules.start();
    this.monitor.start();
    await this.streams.autoStart();
    this.tidying = setInterval(() => void this.tidy().catch(() => {}), TIDY_MS);
    this.tidying.unref();
    await this.tidy();
  }
  async stop(): Promise<void> {
    if (this.tidying) clearInterval(this.tidying);
    await this.schedules.stop();
    this.monitor.stop();
    await this.loads.stopAll();
    await this.scenarios.stop();
    await this.lines.stopAll();
    // Before the workflows, which streams may still be starting.
    await this.streams.stopAll();
    await this.workflows.stop();
    await this.workers.stop();
    await this.pool.closeAll();
    await this.ctx.errors.stop();
  }

  /** Keeps the database from growing without end. */
  private async tidy() {
    const { storage, limits } = this.ctx;
    const live = await this.workflows.liveSnapshots();
    for (const kind of RUN_KINDS) await storage.prune(kind, limits.keepRuns, live);
    await storage.dropMetrics(Date.now() - limits.metricsDays * 86_400_000);
  }

  /** Messages that belong to no run, such as those of a simulator that was started by hand. */
  private show(messages: TraceMessage[]) {
    this.live.push(
      ...messages
        .filter((m) => !m.runId && !m.channelId.endsWith(PROBE))
        .map((m) => shortened(maskedTrace(m, this.pool.masker))),
    );
    if (this.live.length > LIVE_LIMIT) this.live.splice(0, this.live.length - LIVE_LIMIT);
  }

  /** What a test step can ask of the other engines. */
  private services(runId: string, environmentId: string): Services {
    return {
      ...NO_SERVICES,
      pipeline: (r) => this.streams.serve(r, runId, environmentId),
      line: (r, signal) => this.lines.serve(r, runId, environmentId, signal),
      load: (r, signal) => this.loads.serve(r.loadTestId, runId, environmentId, signal),
      workflow: async (r, signal) => {
        const request = {
          workflowId: r.workflowId,
          input: r.input,
          origin: `run ${runId}`,
          correlationId: r.correlationId,
          requestKey: r.requestKey,
          depth: 1,
        };
        const [one] = await this.workflows.startMany([request], signal, r.wait);
        const { runId: child, done } = one!;
        return r.wait ? untilAborted(done, signal) : { runId: child, status: 'queued', output: null, error: '' };
      },
    };
  }
  private async startable(): Promise<Startable> {
    const ids = async (kind: EntityKind) => new Set((await this.deps.storage.list(kind)).map((x) => x.id));
    const [workflow, pipeline, line, load] = await Promise.all(
      (['workflows', 'pipelines', 'lines', 'loadTests'] as const).map(ids),
    );
    return { workflow: workflow!, pipeline: pipeline!, line: line!, load: load! };
  }

  private async secrets(ids: string[]): Promise<Record<string, string>> {
    // The key of the workflow states is kept in the same place, but it is nobody's password.
    if (ids.includes(STATE_KEY)) throw new AppError('forbidden', 'This is not a password');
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
    for (const id of ids) if (id !== STATE_KEY && !text.includes(id)) await this.deps.storage.removeSecret(id);
  }

  // ---- requests ----------------------------------------------------------------------------

  readonly handlers: { [K in HostRequest]: (input: never, signal: AbortSignal) => Promise<Responses[K]> } = {
    'catalog.manifests': async () => this.manifests,
    'entity.list': async ({ kind }: { kind: EntityKind }) =>
      this.deps.storage.list(kind) as Promise<EntityOf<EntityKind>[]>,
    'entity.save': async ({ kind, value }: { kind: EntityKind; value: EntityOf<EntityKind> }) => {
      if (kind === 'channels') this.ctx.manifest((value as Channel).protocol);
      const saved = (await this.deps.storage.save(kind, value)) as EntityOf<EntityKind>;
      await this.changed(kind);
      return saved;
    },
    'entity.remove': async ({ kind, id }: { kind: EntityKind; id: string }) => {
      // First, because it may not be possible yet.
      if (kind === 'pipelines') await this.streams.remove(id);
      await this.deps.storage.remove(kind, id);
      await this.changed(kind);
      return null;
    },
    'flow.validate': async (q: {
      type: 'scenario' | 'workflow' | 'pipeline';
      value: Scenario | Workflow | Pipeline;
      environmentId: string | null;
    }) => {
      const [defs, environment, known] = await Promise.all([
        this.ctx.definitions(),
        this.ctx.environment(q.environmentId),
        this.startable(),
      ]);
      return this.check(q.type, q.value, defs, environment, known);
    },
    'mapping.preview': async ({ mapping, input }: { mapping: EntityOf<'mappings'>; input: string }) => {
      try {
        const output = applyMapping(mapping, JSON.parse(input));
        const target = mapping.targetSchemaId
          ? (await this.ctx.definitions()).schemas.find((s) => s.id === mapping.targetSchemaId)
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
      const variables = (await this.ctx.environment(environmentId))?.variables ?? {};
      const defs = await this.ctx.definitions();
      // A separate ID keeps the test away from an endpoint that is already in use.
      const probe = { ...channel, id: `${channel.id.slice(0, 50)}${PROBE}` };
      const simulated = binding === 'virtual' && this.ctx.manifest(channel.protocol).simulator !== 'none';
      const running = this.pool.list().some((e) => e.channelId === channel.id && e.side === 'system');
      const held: Lease[] = [];
      const open = async (side: 'system' | 'peer', probed: boolean) =>
        held.push(
          await this.pool.acquire({ channel: probe, binding, side, defs, variables, scope: 'test', probe: probed }),
        );
      try {
        if (simulated && !running) await open('system', false);
        // A simulated system is known to be there, and a question would set off its rules.
        await open('peer', !simulated);
        return { ok: true, message: '', durationMs: performance.now() - t0 };
      } catch (e) {
        return { ok: false, message: (e as Error).message, durationMs: performance.now() - t0 };
      } finally {
        for (const lease of held.reverse()) await lease.release();
      }
    },

    'simulator.start': async ({ channelId, environmentId }: { channelId: string; environmentId: string | null }) => {
      if (this.manual.has(channelId)) return null;
      const defs = await this.ctx.definitions();
      const channel = defs.channels.find((c) => c.id === channelId);
      if (!channel) throw new AppError('notFound', 'The channel does not exist');
      if (this.ctx.manifest(channel.protocol).simulator === 'none')
        throw new AppError('noSimulator', 'This protocol has no simulator');
      const variables = (await this.ctx.environment(environmentId))?.variables ?? {};
      if (this.manual.has(channelId)) return null;
      const lease = this.pool.acquire({
        channel,
        binding: 'virtual',
        side: 'system',
        defs,
        variables,
        scope: '',
      });
      this.manual.set(channelId, lease);
      try {
        await lease;
      } catch (e) {
        this.manual.delete(channelId);
        throw e;
      }
      return null;
    },
    'simulator.stop': async ({ channelId }: { channelId: string }) => {
      const lease = this.manual.get(channelId);
      this.manual.delete(channelId);
      await (await lease)?.release();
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
      this.scenarios.start(scenarioId, environmentId),
    'run.cancel': async ({ runId }: { runId: string }) => {
      if (!(await this.scenarios.cancel(runId))) await this.workflows.cancel(runId);
      return null;
    },
    'run.watch': async ({ runId }: { runId: string | null }) => {
      this.watched = runId;
      return null;
    },
    'workflow.start': async ({ workflowId, input }: { workflowId: string; input: Record<string, unknown> }) => {
      const { runId } = await this.workflows.start({ workflowId, input, origin: 'user' });
      return { runId };
    },
    'workflow.retry': async ({ runId, useLatest }: { runId: string; useLatest: boolean }) => {
      await this.workflows.retry(runId, useLatest);
      return null;
    },
    'schedule.preview': async ({ schedule }: { schedule: Schedule }) => {
      try {
        return { next: nextTimes(schedule, 5), error: '' };
      } catch (e) {
        return { next: [], error: (e as Error).message };
      }
    },
    'pipeline.start': async ({ pipelineId, sinceTs }: { pipelineId: string; sinceTs: number | null }) =>
      this.streams.start(pipelineId, { origin: 'user', sinceTs }),
    'pipeline.stop': async ({ pipelineId, mode }: { pipelineId: string; mode: 'stop' | 'drain' }) =>
      this.streams.stop(pipelineId, mode),
    'pipeline.fault': async (q: { pipelineId: string; nodeId: string; spec: FaultSpec | null }) => {
      await this.streams.fault(q.pipelineId, q.nodeId, q.spec);
      return null;
    },
    'dlq.list': async (q: { pipelineId: string; text: string; limit: number; offset: number }) => {
      // Masking needs to know the passwords, also when nothing has connected since the start.
      await this.pool.learnSecrets((await this.deps.storage.list('channels')) as Channel[]);
      return this.streams.dead(q.pipelineId, q.limit, q.offset, q.text);
    },
    'dlq.retry': async ({ pipelineId, ids }: { pipelineId: string; ids: number[] | null }) => ({
      count: this.streams.retryDead(pipelineId, ids),
    }),
    'dlq.remove': async ({ pipelineId, ids }: { pipelineId: string; ids: number[] | null }) => ({
      count: this.streams.removeDead(pipelineId, ids),
    }),
    'line.start': async ({ lineId, environmentId }: { lineId: string; environmentId: string | null }) =>
      this.lines.start(lineId, environmentId, 'user'),
    'line.stop': async ({ lineId }: { lineId: string }) => {
      await this.lines.stop(lineId);
      return null;
    },
    'load.start': async ({ loadTestId, environmentId }: { loadTestId: string; environmentId: string | null }) => {
      const { runId } = await this.loads.start(loadTestId, environmentId, 'user');
      return { runId };
    },
    'load.stop': async ({ loadTestId }: { loadTestId: string }) => {
      await this.loads.stop(loadTestId);
      return null;
    },
    'plugin.list': async () => this.plugins.list(),
    'plugin.enable': async ({ name, on }: { name: string; on: boolean }) => {
      await this.plugins.enable(name, on);
      return this.plugins.list();
    },
    'plugin.remove': async ({ name }: { name: string }) => {
      await this.plugins.remove(name);
      return this.plugins.list();
    },
    'monitor.now': async () => this.monitor.now(),
    'monitor.history': async ({ subject, since }: { subject: string; since: number }) =>
      this.monitor.history(subject, since),
    'monitor.errors': async ({ minutes }: { minutes: number }) => this.ctx.errors.overview(minutes),
    'run.list': async (q: Parameters<StorageClient['runs']>[0]) => this.deps.storage.runs(q),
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
    'settings.get': async () => this.ctx.settings,
    'settings.set': async (changes: Partial<Settings>) => {
      return this.ctx.saveSettings(changes);
    },
    'ai.models': async (_: null, signal: AbortSignal) => {
      const { ai } = this.ctx.settings;
      return createProvider(ai, await this.aiKey(ai.secretId)).models(signal);
    },
    'ai.analyzeRun': async ({ runId, language }: { runId: string; language: 'ko' | 'en' }, signal: AbortSignal) => {
      const { ai } = this.ctx.settings;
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
    'ai.draft': async (
      { type, prompt, language }: { type: GraphType; prompt: string; language: 'ko' | 'en' },
      signal: AbortSignal,
    ) => {
      const { ai } = this.ctx.settings;
      const defs = await this.ctx.definitions();
      const flow = await draftFlow(
        ai,
        await this.aiKey(ai.secretId),
        type,
        prompt,
        defs,
        this.manifests,
        language,
        signal,
      );
      return { flow, issues: this.check(type, flow, defs, null, await this.startable()) };
    },
    'sample.install': async () => {
      const all = sample(this.ctx.settings.language);
      for (const [kind, items] of all) for (const item of items) await this.deps.storage.save(kind, item as never);
      await this.changed('workflows');
      return { scenarioIds: all.find(([k]) => k === 'scenarios')![1].map((s) => s.id) };
    },
  };

  private check(
    type: GraphType,
    value: Scenario | Workflow | Pipeline,
    defs: Definitions,
    environment: Environment | null,
    known: Startable,
  ) {
    return type === 'pipeline'
      ? validatePipeline(value as Pipeline, defs, environment, this.manifests, known)
      : validateFlow(value as Workflow, defs, environment, this.manifests, type, known);
  }

  private async aiKey(secretId: string | null): Promise<string> {
    return secretId ? ((await this.secrets([secretId]))[secretId] ?? '') : '';
  }

  /** Main asks the user for the folder, so the UI alone can never choose one. */
  async setFilesRoot(path: string): Promise<Settings> {
    return this.ctx.saveSettings({ filesRoot: path });
  }
  /** Main asks for the path first, so this is not part of the UI's request list. */
  async exportReport(runId: string, format: 'html' | 'xlsx', language: 'ko' | 'en', path: string): Promise<void> {
    const { run, snapshot } = await this.deps.storage.run(runId);
    await writeReport(this.deps.storage, run, snapshot as RunSnapshot, format, language, path, (subject, since) =>
      this.monitor.history(subject, since),
    );
  }

  private async changed(kind: EntityKind) {
    this.ctx.version++;
    if (kind === 'workflows') await this.schedules.sync();
  }
}
