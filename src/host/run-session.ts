import { channelsOf } from '../core/graph.ts';
import { bindingOf } from '../core/mode.ts';
import type { AdapterManifest } from '../core/port.ts';
import { summarizeLatency } from '../core/stats.ts';
import { untilAborted } from '../engine/abort.ts';
import { ChannelPort } from '../engine/channel-port.ts';
import type { FlowBundle, GraphJob } from '../engine/graph-job.ts';
import { Masker } from '../engine/masking.ts';
import type { Services, StepRecord } from '../engine/services.ts';
import type { EndpointHandle } from '../engine/types.ts';
import type { Events, NodeProgress } from '../shared/ipc.ts';
import type {
  Definitions,
  Environment,
  RunStatus,
  RunSummary,
  Scenario,
  Side,
  StepResult,
  TraceMessage,
} from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import type { EndpointPool, Lease } from './endpoint-pool.ts';
import type { Executor } from './executor.ts';
import type { StorageClient } from './storage-client.ts';

const PROGRESS_MS = 200;
const FLUSH_MS = 250;
/** Step details are stored per step, so a large body is cut there; the trace keeps more of it. */
const MAX_DETAIL = 4000;
const MAX_LATENCIES = 200_000;

export interface RunSessionDeps {
  runId: string;
  bundle: FlowBundle;
  job?: Omit<GraphJob, 'runId'>;
  timeoutMs: number;
  /**
   * A test run opens every connection before it begins and sees every message on them. A workflow
   * connects when a step needs it and shares its connections with other workflows.
   */
  kind: 'scenario' | 'workflow';
  executor: Executor;
  services: Services;
  record?(key: string, record: StepRecord | null): Promise<void>;
  pool: EndpointPool;
  storage: Pick<StorageClient, 'append' | 'finishRun'>;
  progress(event: Events['run.progress']): void;
  /** Every error, with passwords left out. `where` is the step, empty when it was the run as a whole. */
  failed(text: string, where: string, handled: boolean): void;
  /** The run is over, and does not go on later. */
  ended(status: RunStatus): void;
}

/** Everything a flow needs to know about its definitions, gathered once. */
export function bundleOf(
  id: string,
  flow: Pick<Scenario, 'variables' | 'graph'> & { output?: string },
  environment: Environment,
  defs: Definitions,
  manifest: (protocol: string) => AdapterManifest,
): FlowBundle {
  const used = channelsOf(flow);
  const channels = defs.channels.filter((c) => used.has(c.id));
  const protocols = new Set(channels.map((c) => c.protocol));
  return {
    id,
    flow: { variables: flow.variables, graph: flow.graph },
    environment,
    defs: { ...defs, channels },
    manifests: [...protocols].map(manifest),
    bindings: Object.fromEntries(channels.map((c) => [c.id, bindingOf(environment, c.systemId)])),
    output: flow.output ?? '',
  };
}
/** Shared workflow connections stay open this long, so the next run does not have to connect again. */
const WORKFLOW_LINGER = 30_000;

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

/** What is kept of a step. Masked first and cut second, so that no part of a password is left over. */
function storedStep(s: StepResult, masker: Masker): StepResult {
  const cut = (value: unknown): unknown => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text !== undefined && text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}…` : value;
  };
  const details = (value: unknown): unknown =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'payload' ? cut(v) : details(v)]))
      : value;
  return {
    ...s,
    correlationId: masker.text(s.correlationId),
    message: clip(masker.text(s.message), MAX_DETAIL),
    assertions: s.assertions.map((a) => ({
      name: clip(masker.text(a.name), 500),
      passed: a.passed,
      expected: clip(masker.text(a.expected), 500),
      actual: clip(masker.text(a.actual), 500),
    })),
    ...(s.data === undefined ? {} : { data: details(masker.value(s.data)) }),
  };
}

export function maskedTrace(m: TraceMessage, masker: Masker): TraceMessage {
  return {
    ...m,
    operation: masker.text(m.operation),
    address: masker.text(m.address),
    status: masker.text(m.status),
    correlationId: masker.text(m.correlationId),
    headers: masker.headers(m.headers),
    payload: masker.value(m.payload),
    error: masker.text(m.error),
  };
}

/** One execution from opening connections to the stored summary. */
export class RunSession {
  readonly runId: string;
  private readonly deps: RunSessionDeps;
  private readonly controller = new AbortController();
  private readonly masker: Masker;
  private readonly ports = new Map<string, ChannelPort>();
  private readonly held = new Map<string, Promise<Lease>>();
  private readonly over = new AbortController();
  // Node IDs come from files and drafts, so names such as `__proto__` have to be ordinary keys.
  private readonly nodes: Record<string, NodeProgress> = Object.create(null);
  private dirty = new Set<string>();
  private traces: TraceMessage[] = [];
  private steps: StepResult[] = [];
  private writing: Promise<void> = Promise.resolve();
  private writeError: Error | null = null;
  private readonly startedAt = Date.now();
  private readonly latencies: number[] = [];
  private readonly summary: RunSummary = {
    steps: { total: 0, passed: 0, failed: 0, skipped: 0 },
    assertions: { total: 0, failed: 0 },
    messages: 0,
    firstError: '',
    latency: summarizeLatency([]),
  };

  constructor(deps: RunSessionDeps) {
    this.deps = deps;
    this.runId = deps.runId;
    this.masker = new Masker(deps.pool.masker);
  }

  cancel() {
    this.controller.abort(new AppError('cancelled', 'The run was cancelled'));
  }

  /** Messages from any endpoint of this run. */
  private onTrace(messages: TraceMessage[]) {
    for (const m of messages) this.masker.learn(m.headers);
    for (const m of messages) {
      if (m.side === 'peer' && m.phase === 'response' && this.latencies.length < MAX_LATENCIES)
        this.latencies.push(m.durationMs);
      // The scenario works with the real message; only the stored copy is masked.
      this.traces.push({ ...maskedTrace(m, this.masker), runId: this.runId });
    }
    this.summary.messages += messages.length;
    // Only steps of a test run look back at messages.
    if (this.deps.kind === 'scenario') this.deps.executor.trace(this.runId, messages);
  }

  async run(): Promise<{ status: RunStatus; error: string }> {
    const progress = setInterval(() => this.report(), PROGRESS_MS);
    const flush = setInterval(() => this.flush(), FLUSH_MS);
    const limit = setTimeout(
      () =>
        this.controller.abort(
          new AppError('timeout', `The ${this.deps.kind} ran longer than ${this.deps.timeoutMs} ms`),
        ),
      this.deps.timeoutMs,
    );
    let status: RunStatus = 'failed';
    let error = '';
    let thrown = false;
    try {
      if (this.deps.kind === 'scenario') await this.connect();
      const result = await this.deps.executor.run(
        this.deps.bundle,
        { input: {}, ...this.deps.job, runId: this.runId },
        {
          execute: async (channelId, side, request, signal) =>
            (await untilAborted(this.endpoint(channelId, side), signal)).execute(
              { ...request, runId: this.runId },
              signal,
            ),
          fault: async (channelId, side, spec) => {
            const handle = await this.endpoint(channelId, side);
            await (spec ? handle.injectFault(spec) : handle.clearFaults());
          },
          services: this.deps.services,
          record: (key, record) => this.deps.record?.(key, record) ?? Promise.resolve(),
          step: (s) => this.onStep(s),
        },
        this.controller.signal,
      );
      status = result.status;
      error = result.error;
      this.output = result.output;
      if (this.deps.kind === 'workflow') this.summary.output = this.stored(result.output);
    } catch (e) {
      status = (e as AppError).code === 'cancelled' ? 'cancelled' : 'failed';
      error = (e as Error).message;
      thrown = true;
      this.outOfMemory = (e as AppError).code === 'outOfMemory';
      this.lost = this.outOfMemory || (e as AppError).code === 'workerStopped';
    } finally {
      clearTimeout(limit);
      clearInterval(flush);
      await this.disconnect();
      clearInterval(progress);
      this.report();
      this.flush();
      await this.writing;
    }
    if (this.writeError) {
      status = 'failed';
      error = `Results could not be stored: ${this.writeError.message}`;
    }
    error = clip(this.masker.text(error), 2000);
    this.summary.firstError ||= error;
    // A flow that came to its end as failed has a step that failed, and that one is counted already.
    if (status === 'failed' && (thrown || this.writeError)) this.deps.failed(error, '', false);
    this.summary.latency = summarizeLatency(this.latencies);
    // A workflow that lost its Worker is not over: it continues on another one.
    if (!this.keepsOpen?.(this)) {
      this.deps.ended(status);
      await this.deps.storage.finishRun(this.runId, status, Date.now(), this.summary);
    }
    return { status, error };
  }
  /** Asked at the end whether the run will go on later, in which case its record stays open. */
  keepsOpen?: (session: RunSession) => boolean;
  /** The Worker ended before the flow did. */
  lost = false;
  /** Its Worker used more memory than it may, for this run or for another one. */
  outOfMemory = false;
  output: unknown = null;

  private stored(value: unknown): unknown {
    const masked = this.masker.value(value);
    const text = JSON.stringify(masked) ?? 'null';
    return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}…` : masked;
  }

  // ---- connections -------------------------------------------------------------------------

  private port(channelId: string): ChannelPort {
    const known = this.ports.get(channelId);
    if (known) return known;
    const { defs, manifests, bindings } = this.deps.bundle;
    const channel = defs.channels.find((c) => c.id === channelId);
    const manifest = manifests.find((m) => m.protocol === channel?.protocol);
    if (!channel || !manifest) throw new Error('The channel does not exist');
    const port = new ChannelPort(channel, bindings[channelId] ?? 'virtual', manifest, (side) =>
      this.endpoint(channelId, side),
    );
    this.ports.set(channelId, port);
    return port;
  }

  private async endpoint(channelId: string, side: Side): Promise<EndpointHandle> {
    const key = `${channelId}|${side}`;
    let held = this.held.get(key);
    if (!held) {
      held = this.lease(channelId, side);
      this.held.set(key, held);
      // A failed attempt is forgotten so that a retry can connect again.
      held.catch(() => this.held.delete(key));
    }
    return (await held).handle;
  }
  private async lease(channelId: string, side: Side): Promise<Lease> {
    const port = this.port(channelId);
    const { binding, channel } = port;
    // Our side can only connect to a simulator that is already there.
    if (side === 'peer' && binding === 'virtual' && port.manifest.simulator !== 'none')
      await this.endpoint(channelId, 'system');
    const shared = this.deps.kind === 'workflow';
    const { defs, environment } = this.deps.bundle;
    return this.deps.pool.acquire({
      channel,
      binding,
      side,
      defs,
      variables: environment.variables,
      signal: AbortSignal.any([this.controller.signal, this.over.signal]),
      scope: shared ? `workflow ${environment.id}` : this.runId,
      ...(shared ? { lingerMs: WORKFLOW_LINGER } : {}),
      ...(shared && side === 'system'
        ? {}
        : {
            onTrace: (messages) => {
              const mine = shared ? messages.filter((m) => m.runId === this.runId) : messages;
              if (mine.length > 0) this.onTrace(mine);
            },
          }),
    });
  }

  /** Simulators first, then the connections that need them or that must already be listening. */
  private async connect() {
    const needsPeer = new Set<string>();
    const used = new Set<string>();
    for (const n of this.deps.bundle.flow.graph.nodes) {
      if (n.kind === 'action') {
        used.add(n.data.channelId);
        if (n.data.actor === 'peer') needsPeer.add(n.data.channelId);
      } else if (n.kind === 'expect') {
        used.add(n.data.channelId);
        if (this.port(n.data.channelId).observation(n.data.observe).side === 'peer') needsPeer.add(n.data.channelId);
      } else if (n.kind === 'verify') {
        for (const [id, what] of [
          [n.data.fromChannelId, n.data.fromSide],
          [n.data.toChannelId, n.data.toSide],
        ] as const) {
          used.add(id);
          if (this.port(id).observation(what).side === 'peer') needsPeer.add(id);
        }
      } else if (n.kind === 'fault') used.add(n.data.channelId);
    }
    const open = async (ids: Iterable<string>, side: Side) => {
      const { signal } = this.controller;
      const results = await untilAborted(Promise.allSettled([...ids].map((id) => this.endpoint(id, side))), signal);
      signal.throwIfAborted();
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
    };
    const simulated = [...used].filter(
      (id) => this.port(id).binding === 'virtual' && this.port(id).manifest.simulator !== 'none',
    );
    await open(simulated, 'system');
    // A peer that a retry step can still reach later is not fatal here, except when messages would be missed.
    await open(needsPeer, 'peer');
  }

  private async disconnect() {
    const held = [...this.held];
    this.held.clear();
    this.over.abort(new Error('The run is over'));
    const release = async (side: Side) => {
      await Promise.all(
        held
          .filter(([key]) => key.endsWith(`|${side}`))
          .map(async ([, pending]) => {
            // One that was still opening has been given up above.
            const lease = await pending.catch(() => null);
            if (!lease) return;
            // The endpoint may live on as a manual simulator, and faults belong to the run.
            if (this.deps.kind === 'scenario') await lease.handle.clearFaults().catch(() => {});
            await lease.release();
          }),
      );
    };
    await release('peer');
    await release('system');
  }

  // ---- results -----------------------------------------------------------------------------

  private onStep(raw: StepResult) {
    const s = raw.status === 'running' ? raw : storedStep(raw, this.masker);
    this.nodes[s.nodeId] ??= { running: 0, passed: 0, failed: 0, skipped: 0, lastMs: 0, message: '' };
    const node = this.nodes[s.nodeId]!;
    this.dirty.add(s.nodeId);
    if (s.status === 'running') {
      node.running++;
      return;
    }
    if (node.running > 0) node.running--;
    node[s.status]++;
    node.lastMs = s.durationMs;
    node.message = s.message.slice(0, 300);
    this.summary.steps.total++;
    this.summary.steps[s.status]++;
    this.summary.assertions.total += s.assertions.length;
    this.summary.assertions.failed += s.assertions.filter((a) => !a.passed).length;
    if (s.status === 'failed') {
      this.summary.firstError ||= `${s.label || s.kind}: ${s.message}`;
      this.deps.failed(s.message, s.label || s.kind, s.handled === true);
    }
    this.steps.push(s);
  }

  private report() {
    const nodes = Object.fromEntries([...this.dirty].map((id) => [id, { ...this.nodes[id]! }]));
    this.dirty.clear();
    this.deps.progress({
      runId: this.runId,
      nodes,
      messages: this.summary.messages,
      elapsedMs: Date.now() - this.startedAt,
    });
  }

  private flush() {
    if (this.traces.length === 0 && this.steps.length === 0) return;
    const [traces, steps] = [this.traces, this.steps];
    this.traces = [];
    this.steps = [];
    this.writing = this.writing
      .then(() => this.deps.storage.append(this.runId, traces, steps))
      .catch((e) => {
        this.writeError ??= e as Error;
      });
  }
}
