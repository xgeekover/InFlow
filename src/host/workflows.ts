import { createHash, randomUUID } from 'node:crypto';
import { validateFlow } from '../core/graph.ts';
import { untilAborted } from '../engine/abort.ts';
import type { FlowBundle, GraphJob } from '../engine/graph-job.ts';
import { derivedId } from '../engine/runner.ts';
import { NO_SERVICES, type Services, type StepRecord, type WorkflowOutcome } from '../engine/services.ts';
import { EMPTY_ENVIRONMENT } from '../shared/defaults.ts';
import type { RunSnapshot } from '../shared/ipc.ts';
import type { Definitions, Environment, RunRecord, RunStatus, Workflow } from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import type { HostContext } from './context.ts';
import type { Executor } from './executor.ts';
import { bundleOf, RunSession } from './run-session.ts';
import type { StateCipher } from './state-key.ts';

/** One saved version of a workflow with everything it needs. */
interface Version {
  id: string;
  workflow: Workflow;
  environment: Environment;
  bundle: FlowBundle;
  snapshot: RunSnapshot;
  stored: Promise<void> | null;
}
export interface StartRequest {
  workflowId: string;
  input: Record<string, unknown>;
  origin: string;
  correlationId?: string;
  /** The same key always means the same run. */
  requestKey?: string;
  depth?: number;
}
interface Entry {
  runId: string;
  version: Version;
  input: Record<string, unknown>;
  correlationId?: string;
  depth: number;
  /** Asked for by another run, which reads the full result even after a restart. */
  keepOutcome: boolean;
  memory: NonNullable<GraphJob['memory']>;
  crashes: number;
  session: RunSession | null;
  cancelled: boolean;
  done: Promise<WorkflowOutcome>;
  settle(outcome: WorkflowOutcome): void;
}
type SavedStart = Pick<Entry, 'input' | 'correlationId' | 'depth' | 'keepOutcome'>;

const MAX_DEPTH = 10;
/** A run that takes its Worker down with it every time is given up. */
const MAX_CRASHES = 3;

/**
 * Carries out workflows: in line, with limits, and across restarts. What a run has done is on
 * disk before it goes on, so after a crash it continues behind its last finished step.
 */
export class WorkflowRuntime {
  private readonly ctx: HostContext;
  private readonly executor: Executor;
  private readonly cipher: StateCipher;
  private readonly versions = new Map<string, { version: number; made: Promise<Version> }>();
  private readonly entries = new Map<string, Entry>();
  /** Runs in line, by workflow. The order of the map is the order in which workflows get their turn. */
  private readonly lines = new Map<string, Entry[]>();
  private readonly running = new Map<string, number>();
  private total = 0;
  private readonly room = new Set<() => void>();
  private stopping = false;
  readonly counts = { started: 0, passed: 0, failed: 0 };

  constructor(ctx: HostContext, executor: Executor, cipher: StateCipher) {
    this.ctx = ctx;
    this.executor = executor;
    this.cipher = cipher;
  }

  has(runId: string): boolean {
    return this.entries.has(runId);
  }
  get load() {
    return { active: this.total, waiting: [...this.lines.values()].reduce((n, l) => n + l.length, 0), ...this.counts };
  }

  // ---- definitions -------------------------------------------------------------------------

  private version(workflowId: string): Promise<Version> {
    const known = this.versions.get(workflowId);
    if (known?.version === this.ctx.version) return known.made;
    const made = this.make(workflowId);
    this.versions.set(workflowId, { version: this.ctx.version, made });
    made.catch(() => this.versions.delete(workflowId));
    return made;
  }
  private async make(workflowId: string): Promise<Version> {
    const { ctx } = this;
    const [workflow, defs] = await Promise.all([ctx.find('workflows', workflowId), ctx.definitions()]);
    const environment = (await ctx.environment(workflow.environmentId)) ?? EMPTY_ENVIRONMENT;
    const known = { workflow: new Set((await ctx.storage.list('workflows')).map((w) => w.id)) };
    const issues = validateFlow(workflow, defs, environment, ctx.manifests, 'workflow', known).filter(
      (i) => i.severity === 'error',
    );
    if (issues.length > 0)
      throw new AppError('invalidWorkflow', 'The workflow has problems that must be fixed first', issues);
    return this.versionOf(workflow, environment, defs);
  }
  private versionOf(workflow: Workflow, environment: Environment, defs: Definitions): Version {
    const bundle = bundleOf('', workflow, environment, defs, this.ctx.manifest);
    // Schedules and limits do not change what a run does.
    const id = createHash('sha256')
      .update(JSON.stringify([workflow, bundle]))
      .digest('hex')
      .slice(0, 32);
    return {
      id,
      workflow,
      environment,
      bundle: { ...bundle, id },
      snapshot: { subject: workflow, environment, defs: bundle.defs },
      stored: null,
    };
  }
  /** Versions that a new run may still refer to. */
  async liveSnapshots(): Promise<string[]> {
    const live = await Promise.allSettled([...this.versions.values()].map((v) => v.made));
    return live.flatMap((r) => (r.status === 'fulfilled' ? [r.value.id] : []));
  }

  // ---- starting ----------------------------------------------------------------------------

  async start(request: StartRequest): Promise<{ runId: string; done: Promise<WorkflowOutcome> }> {
    const [one] = await this.startMany([request]);
    return one!;
  }

  /**
   * Resolves when every run is on disk. With `signal` the call waits for room in the line, which is
   * how a stream is slowed down; without it a full line is an error.
   */
  async startMany(
    requests: StartRequest[],
    signal?: AbortSignal,
  ): Promise<{ runId: string; done: Promise<WorkflowOutcome> }[]> {
    if (this.stopping) throw new AppError('stopping', 'The app is closing');
    const byWorkflow = new Map<string, number>();
    for (const r of requests) {
      if ((r.depth ?? 0) > MAX_DEPTH)
        throw new AppError('tooDeep', `Workflows call each other more than ${MAX_DEPTH} deep`);
      byWorkflow.set(r.workflowId, (byWorkflow.get(r.workflowId) ?? 0) + 1);
    }
    for (const [id, n] of byWorkflow) await this.reserve(id, n, signal);
    const now = Date.now();
    const made = await Promise.all(
      requests.map(async (r) => {
        const version = await this.version(r.workflowId);
        // Kept with the definition, so later changes leave this run alone.
        version.stored ??= this.ctx.storage.saveSnapshot(version.id, version.snapshot);
        await version.stored;
        const runId = r.requestKey ? derivedId('workflow', r.requestKey) : randomUUID();
        const start: SavedStart = {
          input: r.input,
          ...(r.correlationId ? { correlationId: r.correlationId } : {}),
          depth: r.depth ?? 0,
          keepOutcome: r.requestKey !== undefined && r.origin.startsWith('run '),
        };
        const run: RunRecord = {
          id: runId,
          kind: 'workflow',
          origin: r.origin,
          scenarioId: version.workflow.id,
          scenarioName: version.workflow.name,
          environmentId: version.environment.id,
          environmentName: version.environment.name,
          mode: version.environment.mode,
          status: 'queued',
          startedAt: now,
          finishedAt: null,
          summary: null,
        };
        return { run, version, start };
      }),
    );
    const created = new Set(
      await this.ctx.storage.createRuns(
        made.map((m) => ({
          run: m.run,
          snapshotId: m.version.id,
          state: this.cipher.seal(`${m.run.id}/@start`, m.start),
        })),
      ),
    );
    const out = [];
    for (const m of made) {
      const runId = m.run.id;
      if (created.has(runId)) {
        const entry = this.entry(runId, m.version, m.start);
        this.enqueue(entry);
        this.counts.started++;
        out.push({ runId, done: entry.done });
      } else out.push({ runId, done: this.outcomeOf(runId) });
    }
    this.pump();
    return out;
  }

  private async reserve(workflowId: string, n: number, signal?: AbortSignal): Promise<void> {
    const { workflow } = await this.version(workflowId);
    for (;;) {
      const waiting = this.lines.get(workflowId)?.length ?? 0;
      const free = workflow.maxConcurrent - (this.running.get(workflowId) ?? 0);
      // A batch larger than the whole line still has to get in once the line is empty.
      if (waiting + n <= Math.max(free, 0) + workflow.maxQueued || (signal && waiting === 0)) return;
      if (!signal)
        throw new AppError('queueFull', `${workflow.name}: ${waiting} runs are waiting, and no more are allowed`);
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const check = () => {
          this.room.delete(check);
          signal.removeEventListener('abort', aborted);
          resolve();
        };
        const aborted = () => {
          this.room.delete(check);
          reject(signal.reason);
        };
        this.room.add(check);
        signal.addEventListener('abort', aborted, { once: true });
      });
    }
  }

  private entry(
    runId: string,
    version: Version,
    start: SavedStart,
    memory: Entry['memory'] = { records: [], begun: [] },
  ) {
    let settle!: Entry['settle'];
    const done = new Promise<WorkflowOutcome>((resolve) => {
      settle = resolve;
    });
    const entry: Entry = {
      ...start,
      runId,
      version,
      memory,
      crashes: 0,
      session: null,
      cancelled: false,
      done,
      settle,
    };
    this.entries.set(runId, entry);
    return entry;
  }
  private enqueue(entry: Entry) {
    const { id } = entry.version.workflow;
    const line = this.lines.get(id);
    if (line) line.push(entry);
    else this.lines.set(id, [entry]);
  }

  /** Every workflow gets one turn after the other, so a busy one cannot keep the others out. */
  private pump() {
    if (this.stopping) return;
    let moved = true;
    while (moved && this.total < this.ctx.limits.workflowRuns) {
      moved = false;
      for (const [id, line] of [...this.lines]) {
        if (this.total >= this.ctx.limits.workflowRuns) break;
        const limit = line[0]!.version.workflow.maxConcurrent;
        if ((this.running.get(id) ?? 0) >= limit) continue;
        const entry = line.shift()!;
        this.lines.delete(id);
        if (line.length > 0) this.lines.set(id, line);
        moved = true;
        this.count(id, 1);
        void this.carryOut(entry);
      }
    }
    for (const check of [...this.room]) check();
  }
  private count(workflowId: string, by: 1 | -1) {
    this.total += by;
    const n = (this.running.get(workflowId) ?? 0) + by;
    if (n > 0) this.running.set(workflowId, n);
    else this.running.delete(workflowId);
  }

  // ---- one run -----------------------------------------------------------------------------

  private async carryOut(entry: Entry): Promise<void> {
    const { runId, version } = entry;
    const { ctx } = this;
    const session = new RunSession({
      runId,
      kind: 'workflow',
      bundle: version.bundle,
      job: {
        input: entry.input,
        ...(entry.correlationId ? { correlationId: entry.correlationId } : {}),
        memory: entry.memory,
      },
      timeoutMs: version.workflow.timeoutMs,
      executor: this.executor,
      services: this.services(entry),
      record: (key, record) => this.remember(runId, key, record),
      pool: ctx.pool,
      storage: ctx.storage,
      progress: (e) => ctx.emit('run.progress', e),
    });
    entry.session = session;
    let again = false;
    session.keepsOpen = () => {
      // Closing the app leaves the run as it is; it goes on after the next start.
      again = !entry.cancelled && (this.stopping || (session.lost && ++entry.crashes < MAX_CRASHES));
      return again;
    };
    // Written in the background: only the list of runs shows it.
    ctx.storage.setRunStatus(runId, 'running').catch(() => {});
    if (entry.cancelled) session.cancel();
    const { status, error } = await session
      .run()
      .catch((e) => ({ status: 'failed' as RunStatus, error: (e as Error).message }));
    this.count(version.workflow.id, -1);
    if (again) {
      if (!this.stopping) {
        entry.memory = (await this.recall(runId)).memory;
        this.enqueue(entry);
        this.pump();
      }
      return;
    }
    await this.finish(entry, status, error, session.output);
  }

  private async finish(entry: Entry, status: RunStatus, error: string, output: unknown) {
    const { runId } = entry;
    const outcome: WorkflowOutcome = { runId, status, output, error };
    this.counts[status === 'passed' ? 'passed' : 'failed']++;
    try {
      if (entry.keepOutcome) await this.remember(runId, '@outcome', outcome as never);
      // A failed run keeps what it knows, so it can go on from the step that failed.
      if (status === 'passed' || status === 'cancelled') await this.ctx.storage.dropState(runId, entry.keepOutcome);
    } catch {
      // What stays behind goes away together with the run.
    }
    this.entries.delete(runId);
    entry.settle(outcome);
    this.ctx.emit('run.finished', { runId, kind: 'workflow', status, error });
    this.pump();
  }

  private services(entry: Entry): Services {
    return {
      ...NO_SERVICES,
      workflow: async (r, signal) => {
        const { runId, done } = await this.start({
          workflowId: r.workflowId,
          input: r.input,
          origin: `run ${entry.runId}`,
          correlationId: r.correlationId,
          requestKey: r.requestKey,
          depth: entry.depth + 1,
        });
        if (!r.wait) return { runId, status: 'queued', output: null, error: '' };
        // Whoever only waits gives its place to others, or parents could block their own children.
        const { id } = entry.version.workflow;
        this.count(id, -1);
        this.pump();
        try {
          return await untilAborted(done, signal);
        } finally {
          this.count(id, 1);
        }
      },
    };
  }

  // ---- memory ------------------------------------------------------------------------------

  private remember(runId: string, key: string, record: StepRecord | null): Promise<void> {
    return this.ctx.storage.saveState([
      { runId, key, value: this.cipher.seal(`${runId}/${key}`, record === null ? { begun: true } : { record }) },
    ]);
  }
  private async recall(
    runId: string,
  ): Promise<{ start: SavedStart | null; memory: Entry['memory']; outcome: WorkflowOutcome | null }> {
    const memory: Entry['memory'] = { records: [], begun: [] };
    let start: SavedStart | null = null;
    let outcome: WorkflowOutcome | null = null;
    for (const { key, value } of await this.ctx.storage.state(runId)) {
      const opened = this.cipher.open(`${runId}/${key}`, value);
      if (key === '@start') start = opened as SavedStart;
      else {
        const { record, begun } = opened as { record?: StepRecord; begun?: boolean };
        if (key === '@outcome') outcome = record as unknown as WorkflowOutcome;
        else if (begun) memory.begun.push(key);
        else memory.records.push([key, record!]);
      }
    }
    return { start, memory, outcome };
  }
  private async outcomeOf(runId: string): Promise<WorkflowOutcome> {
    const active = this.entries.get(runId);
    if (active) return active.done;
    const kept = (await this.recall(runId)).outcome;
    if (kept) return kept;
    const { run } = await this.ctx.storage.run(runId);
    return { runId, status: run.status, output: run.summary?.output ?? null, error: run.summary?.firstError ?? '' };
  }

  /** Continues what was cut off by the end of the app. */
  async recover(): Promise<number> {
    let resumed = 0;
    for (const { run, snapshot } of await this.ctx.storage.unfinished('workflow')) {
      const { subject, environment, defs } = snapshot as RunSnapshot;
      const workflow = subject as Workflow;
      try {
        if (workflow.onRestart === 'abort') throw new Error('The app was closed while the workflow was running');
        const { start, memory } = await this.recall(run.id);
        if (!start) throw new Error('The saved state is missing');
        this.enqueue(this.entry(run.id, this.versionOf(workflow, environment, defs), start, memory));
        resumed++;
      } catch (e) {
        const message = `Not resumed: ${(e as Error).message}`;
        await this.ctx.storage.finishRun(run.id, 'aborted', Date.now(), {
          steps: { total: 0, passed: 0, failed: 0, skipped: 0 },
          assertions: { total: 0, failed: 0 },
          messages: 0,
          firstError: message,
          latency: { count: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 },
        });
      }
    }
    this.pump();
    return resumed;
  }

  /** Runs a failed workflow again from the step that failed, by choice with the current definition. */
  async retry(runId: string, useLatest: boolean): Promise<void> {
    if (this.entries.has(runId)) throw new AppError('busy', 'The run is still going on');
    const { run, snapshot } = await this.ctx.storage.run(runId);
    if (run.kind !== 'workflow' || !['failed', 'aborted'].includes(run.status))
      throw new AppError('notRetryable', 'Only a workflow that failed can go on');
    const { start, memory } = await this.recall(runId);
    if (!start) throw new AppError('notRetryable', 'The saved state of this run does not exist any more');
    const old = snapshot as RunSnapshot;
    const version = useLatest
      ? await this.version(run.scenarioId)
      : this.versionOf(old.subject as Workflow, old.environment, old.defs);
    await this.ctx.storage.setRunStatus(runId, 'queued');
    // The user has looked at what happened, so steps that were cut off may run again.
    this.enqueue(this.entry(runId, version, start, { records: memory.records, begun: [] }));
    this.pump();
  }

  async cancel(runId: string): Promise<boolean> {
    const entry = this.entries.get(runId);
    if (!entry) return false;
    entry.cancelled = true;
    if (entry.session) {
      entry.session.cancel();
      return true;
    }
    const { id } = entry.version.workflow;
    const line = this.lines.get(id)?.filter((e) => e !== entry) ?? [];
    if (line.length > 0) this.lines.set(id, line);
    else this.lines.delete(id);
    await this.ctx.storage.finishRun(runId, 'cancelled', Date.now(), null);
    await this.finish(entry, 'cancelled', 'The run was cancelled', null);
    return true;
  }

  /** Running workflows are left as they are on disk and go on after the next start. */
  async stop(): Promise<void> {
    this.stopping = true;
    const active = [...this.entries.values()].filter((e) => e.session);
    for (const e of active) e.session!.cancel();
    const deadline = Date.now() + 5000;
    while (this.total > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  }
}
