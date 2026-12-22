import { bindingOf } from '../core/mode.ts';
import type { AdapterManifest } from '../core/port.ts';
import { summarizeLatency } from '../core/stats.ts';
import { untilAborted } from '../engine/abort.ts';
import { ChannelPort } from '../engine/channel-port.ts';
import { Journal } from '../engine/journal.ts';
import { Masker } from '../engine/masking.ts';
import { ScenarioRunner } from '../engine/runner.ts';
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
import type { EndpointPool } from './endpoint-pool.ts';
import type { StorageClient } from './storage-client.ts';

const PROGRESS_MS = 200;
const FLUSH_MS = 250;
/** Step details are stored per step, so a large body is cut there; the trace keeps more of it. */
const MAX_DETAIL = 4000;
const MAX_LATENCIES = 200_000;
/** Message bodies kept in memory for expect and verify steps. */
const MAX_JOURNAL_BYTES = 512 * 1024 * 1024;

export interface RunSessionDeps {
  runId: string;
  scenario: Scenario;
  environment: Environment;
  defs: Definitions;
  manifest(protocol: string): AdapterManifest;
  pool: EndpointPool;
  storage: StorageClient;
  progress(event: Events['run.progress']): void;
}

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
  private readonly journal = new Journal();
  private readonly masker: Masker;
  private readonly ports = new Map<string, ChannelPort>();
  private readonly held = new Map<string, Promise<EndpointHandle>>();
  private readonly opened = new Map<string, EndpointHandle>();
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
  onTrace(messages: TraceMessage[]) {
    for (const m of messages) this.masker.learn(m.headers);
    for (const m of messages) {
      m.runId = this.runId;
      if (m.side === 'peer' && m.phase === 'response' && this.latencies.length < MAX_LATENCIES)
        this.latencies.push(m.durationMs);
      // The scenario works with the real message; only the stored copy is masked.
      this.traces.push(maskedTrace(m, this.masker));
    }
    this.summary.messages += messages.length;
    this.journal.add(messages);
    if (this.journal.bytes > MAX_JOURNAL_BYTES)
      this.controller.abort(new AppError('tooMuchData', 'The run received more than 512 MB of messages'));
  }
  uses(channelId: string): boolean {
    return this.ports.has(channelId);
  }

  async run(): Promise<{ status: RunStatus; error: string }> {
    const progress = setInterval(() => this.report(), PROGRESS_MS);
    const flush = setInterval(() => this.flush(), FLUSH_MS);
    const limit = setTimeout(
      () =>
        this.controller.abort(
          new AppError('timeout', `The scenario ran longer than ${this.deps.scenario.timeoutMs} ms`),
        ),
      this.deps.scenario.timeoutMs,
    );
    let status: RunStatus = 'failed';
    let error = '';
    try {
      await this.connect();
      const result = await new ScenarioRunner({
        runId: this.runId,
        scenario: this.deps.scenario,
        environment: this.deps.environment,
        defs: this.deps.defs,
        journal: this.journal,
        since: performance.timeOrigin + performance.now(),
        port: (id) => this.port(id),
        onStep: (s) => this.onStep(s),
        signal: this.controller.signal,
      }).run();
      status = result.status;
      error = result.error;
    } catch (e) {
      status = (e as AppError).code === 'cancelled' ? 'cancelled' : 'failed';
      error = (e as Error).message;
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
    this.summary.latency = summarizeLatency(this.latencies);
    await this.deps.storage.finishRun(this.runId, status, Date.now(), this.summary);
    return { status, error };
  }

  // ---- connections -------------------------------------------------------------------------

  private port(channelId: string): ChannelPort {
    const known = this.ports.get(channelId);
    if (known) return known;
    const channel = this.deps.defs.channels.find((c) => c.id === channelId);
    if (!channel) throw new Error('The channel does not exist');
    const manifest = this.deps.manifest(channel.protocol);
    const binding = bindingOf(this.deps.environment, channel.systemId);
    const port = new ChannelPort(channel, binding, manifest, (side) => this.endpoint(channelId, side));
    this.ports.set(channelId, port);
    return port;
  }

  private endpoint(channelId: string, side: Side): Promise<EndpointHandle> {
    const key = `${channelId}|${side}`;
    let held = this.held.get(key);
    if (!held) {
      const port = this.port(channelId);
      held = this.deps.pool.acquire(port.channel, port.binding, side, this.deps.defs, this.deps.environment.variables);
      this.held.set(key, held);
      // A failed attempt is forgotten so that a retry can connect again.
      held.then(
        (handle) => this.opened.set(key, handle),
        () => this.held.delete(key),
      );
    }
    return held;
  }

  /** Simulators first, then the connections that need them or that must already be listening. */
  private async connect() {
    const needsPeer = new Set<string>();
    const used = new Set<string>();
    for (const n of this.deps.scenario.graph.nodes) {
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
    const release = async (entries: typeof held) => {
      await Promise.all(
        entries.map(async ([key]) => {
          const [channelId, side] = key.split('|') as [string, Side];
          // The endpoint may live on as a manual simulator, and faults belong to the run.
          await this.opened
            .get(key)
            ?.clearFaults()
            .catch(() => {});
          await this.deps.pool.release(channelId, side);
        }),
      );
    };
    await release(held.filter(([k]) => k.endsWith('|peer')));
    await release(held.filter(([k]) => k.endsWith('|system')));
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
    if (s.status === 'failed') this.summary.firstError ||= `${s.label || s.kind}: ${s.message}`;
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
