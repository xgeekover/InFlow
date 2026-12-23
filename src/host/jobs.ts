import { randomUUID } from 'node:crypto';
import { bindingOf } from '../core/mode.ts';
import type { EndpointSpec } from '../engine/endpoint-runtime.ts';
import { Masker } from '../engine/masking.ts';
import { EMPTY_ENVIRONMENT } from '../shared/defaults.ts';
import type { RunSnapshot } from '../shared/ipc.ts';
import type {
  Channel,
  Definitions,
  Environment,
  LatencySummary,
  RunKind,
  RunStatus,
  TraceMessage,
} from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import type { HostContext } from './context.ts';
import type { DataJob } from './data-plane.ts';
import type { Lease } from './endpoint-pool.ts';
import { maskedTrace } from './run-session.ts';

/** The data process as the engine sees it. In tests it lives in the same process. */
export interface DataLink {
  start(job: DataJob): Promise<void>;
  call(id: string, method: string, params?: unknown): Promise<unknown[]>;
  stop(id: string, params: unknown, timeoutMs: number): Promise<unknown[]>;
  crash(id: string): Promise<void>;
}

const FLUSH_MS = 250;
const MAX_TRACES = 20_000;
export const NO_LATENCY: LatencySummary = { count: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 };

/** The record of something that runs in the data process: history, messages and connections. */
export class DataRun {
  readonly runId = randomUUID();
  readonly environment: Environment;
  readonly startedAt = Date.now();
  readonly origin: string;
  readonly defs: Definitions;
  readonly masker: Masker;
  private readonly ctx: HostContext;
  private readonly kind: RunKind;
  private readonly subject: { id: string; name: string };
  private readonly leases: Lease[] = [];
  private traces: TraceMessage[] = [];
  private flushing: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();
  messages = 0;

  private constructor(
    ctx: HostContext,
    kind: RunKind,
    subject: { id: string; name: string },
    environment: Environment,
    defs: Definitions,
    origin: string,
  ) {
    this.subject = { id: subject.id, name: subject.name };
    this.origin = origin;
    this.ctx = ctx;
    this.kind = kind;
    this.environment = environment;
    this.defs = defs;
    this.masker = new Masker(ctx.pool.masker);
  }

  static async open(
    ctx: HostContext,
    kind: RunKind,
    subject: RunSnapshot['subject'],
    environmentId: string | null,
    origin: string,
    channels: ReadonlySet<string>,
  ): Promise<DataRun> {
    const all = await ctx.definitions();
    const environment = (await ctx.environment(environmentId)) ?? EMPTY_ENVIRONMENT;
    const run = new DataRun(
      ctx,
      kind,
      subject,
      environment,
      {
        ...all,
        channels: all.channels.filter((c) => channels.has(c.id)),
      },
      origin,
    );
    await ctx.storage.createRun(
      {
        id: run.runId,
        kind,
        origin,
        scenarioId: subject.id,
        scenarioName: subject.name,
        environmentId: environment.id,
        environmentName: environment.name,
        mode: environment.mode,
        status: 'running',
        startedAt: run.startedAt,
        finishedAt: null,
        summary: null,
      },
      { subject, environment, defs: run.defs } satisfies RunSnapshot,
    );
    return run;
  }

  channel(id: string): Channel {
    const found = this.defs.channels.find((c) => c.id === id);
    if (!found) throw new AppError('notFound', 'The channel does not exist');
    return found;
  }
  binding(channel: Channel) {
    return bindingOf(this.environment, channel.systemId);
  }
  /** The simulated system behind a channel, when there is one, is started and kept until the end. */
  async simulate(channel: Channel, onTrace?: (messages: TraceMessage[]) => void): Promise<Lease | null> {
    if (this.binding(channel) === 'real' || this.ctx.manifest(channel.protocol).simulator === 'none') return null;
    return this.hold(channel, 'system', onTrace);
  }
  async hold(channel: Channel, side: 'peer' | 'system', onTrace?: (messages: TraceMessage[]) => void): Promise<Lease> {
    const lease = await this.ctx.pool.acquire({
      channel,
      binding: this.binding(channel),
      side,
      defs: this.defs,
      variables: this.environment.variables,
      scope: this.runId,
      ...(onTrace ? { onTrace } : {}),
    });
    this.leases.push(lease);
    return lease;
  }
  /** Settings for a connection that the data process opens itself. */
  connection(channel: Channel, listen = false): Promise<EndpointSpec> {
    return this.ctx.pool.spec(
      channel,
      listen ? 'virtual' : this.binding(channel),
      listen ? 'system' : 'peer',
      this.defs,
      this.environment.variables,
    );
  }

  /** For the overview of errors. `where` is the step of a stream. */
  failed(text: string, where = '', count = 1) {
    const { id, name } = this.subject;
    this.ctx.errors.add({ kind: this.kind, id, name, runId: this.runId }, this.masker.text(text), { where, count });
  }

  record(messages: TraceMessage[]) {
    this.messages += messages.length;
    // Keeping up with what happens is worth more than keeping every message.
    if (this.traces.length > MAX_TRACES) return;
    for (const m of messages) {
      this.masker.learn(m.headers);
      this.traces.push({ ...maskedTrace(m, this.masker), runId: this.runId });
    }
    this.flushing ??= setTimeout(() => this.flush(), FLUSH_MS);
  }
  private flush() {
    if (this.flushing) clearTimeout(this.flushing);
    this.flushing = null;
    if (this.traces.length === 0) return;
    const traces = this.traces;
    this.traces = [];
    this.writing = this.writing.then(() => this.ctx.storage.append(this.runId, traces, [])).catch(() => {});
  }

  async close(
    status: RunStatus,
    error: string,
    metrics: Record<string, number>,
    latency: LatencySummary = NO_LATENCY,
  ): Promise<void> {
    for (const l of this.leases.splice(0).reverse()) await l.release().catch(() => {});
    this.flush();
    await this.writing;
    const text = this.masker.text(error).slice(0, 2000);
    this.ctx.errors.ended({ kind: this.kind, ...this.subject }, status);
    await this.ctx.storage.finishRun(this.runId, status, Date.now(), {
      steps: { total: 0, passed: 0, failed: 0, skipped: 0 },
      assertions: { total: 0, failed: 0 },
      messages: this.messages,
      firstError: text,
      latency,
      metrics,
    });
    this.ctx.emit('run.finished', { runId: this.runId, kind: this.kind, status, error: text });
  }
}
