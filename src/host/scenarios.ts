import { randomUUID } from 'node:crypto';
import { channelsOf, type Startable, validateFlow } from '../core/graph.ts';
import type { Services } from '../engine/services.ts';
import type { RunSnapshot } from '../shared/ipc.ts';
import type { Scenario } from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import type { HostContext } from './context.ts';
import type { Executor } from './executor.ts';
import { bundleOf, RunSession } from './run-session.ts';

const MAX_WAITING = 100;

interface Waiting {
  runId: string;
  scenario: Scenario;
  channels: Set<string>;
  session: RunSession;
}

/**
 * Test runs. Several go on at once as long as they use different channels: two tests on one
 * channel would see each other's messages and faults, so the later one waits.
 */
export class ScenarioRuns {
  private readonly ctx: HostContext;
  private readonly executor: Executor;
  private readonly services: (runId: string, environmentId: string) => Services;
  private readonly cleanUp: (runId: string) => Promise<void>;
  private readonly known: () => Promise<Startable>;
  private waiting: Waiting[] = [];
  private readonly active = new Map<string, Waiting>();
  private readonly finished = new Set<Promise<void>>();
  private stopping = false;

  constructor(
    ctx: HostContext,
    executor: Executor,
    services: (runId: string, environmentId: string) => Services,
    cleanUp: (runId: string) => Promise<void>,
    known: () => Promise<Startable>,
  ) {
    this.ctx = ctx;
    this.executor = executor;
    this.services = services;
    this.cleanUp = cleanUp;
    this.known = known;
  }

  get counts() {
    return { active: this.active.size, waiting: this.waiting.length };
  }

  async start(scenarioId: string, environmentId: string): Promise<{ runId: string }> {
    const { ctx } = this;
    const defs = await ctx.definitions();
    const scenario = await ctx.find('scenarios', scenarioId);
    const environment = (await ctx.environment(environmentId))!;
    const issues = validateFlow(scenario, defs, environment, ctx.manifests, 'scenario', await this.known()).filter(
      (i) => i.severity === 'error',
    );
    if (issues.length > 0)
      throw new AppError('invalidScenario', 'The scenario has problems that must be fixed first', issues);
    if (this.waiting.length >= MAX_WAITING) throw new AppError('busy', 'Too many runs are waiting already');

    const runId = randomUUID();
    const subject = { kind: 'scenario', id: scenarioId, name: scenario.name } as const;
    const session = new RunSession({
      runId,
      kind: 'scenario',
      bundle: bundleOf(runId, scenario, environment, defs, ctx.manifest),
      timeoutMs: scenario.timeoutMs,
      executor: this.executor,
      services: this.services(runId, environmentId),
      pool: ctx.pool,
      storage: ctx.storage,
      progress: (e) => ctx.emit('run.progress', e),
      failed: (text, where, handled) => ctx.errors.add({ ...subject, runId }, text, { where, handled }),
      ended: (status) => ctx.errors.ended(subject, status),
    });
    const snapshot: RunSnapshot = { subject: scenario, environment, defs };
    await ctx.storage.createRun(
      {
        id: runId,
        kind: 'scenario',
        origin: '',
        scenarioId,
        scenarioName: scenario.name,
        environmentId,
        environmentName: environment.name,
        mode: environment.mode,
        status: 'queued',
        startedAt: Date.now(),
        finishedAt: null,
        summary: null,
      },
      snapshot,
    );
    this.waiting.push({ runId, scenario, channels: channelsOf(scenario), session });
    this.pump();
    return { runId };
  }

  private pump() {
    if (this.stopping) return;
    // Channels of runs further ahead count as taken, or a run that needs many would never get its turn.
    const taken = new Set([...this.active.values()].flatMap((a) => [...a.channels]));
    for (const w of [...this.waiting]) {
      if (this.active.size >= this.ctx.limits.scenarioRuns) return;
      const free = [...w.channels].every((c) => !taken.has(c));
      for (const c of w.channels) taken.add(c);
      if (!free) continue;
      this.waiting = this.waiting.filter((x) => x !== w);
      this.begin(w);
    }
  }

  private begin(w: Waiting) {
    this.active.set(w.runId, w);
    const done = (async () => {
      await this.ctx.storage.setRunStatus(w.runId, 'running').catch(() => {});
      const { status, error } = await w.session
        .run()
        .catch((e) => ({ status: 'failed' as const, error: (e as Error).message }));
      await this.cleanUp(w.runId).catch(() => {});
      this.active.delete(w.runId);
      this.ctx.emit('run.finished', { runId: w.runId, kind: 'scenario', status, error });
      this.pump();
    })();
    this.finished.add(done);
    void done.finally(() => this.finished.delete(done));
  }

  async cancel(runId: string): Promise<boolean> {
    const active = this.active.get(runId);
    if (active) {
      active.session.cancel();
      return true;
    }
    const waiting = this.waiting.find((w) => w.runId === runId);
    if (!waiting) return false;
    this.waiting = this.waiting.filter((w) => w !== waiting);
    await this.ctx.storage.finishRun(runId, 'cancelled', Date.now(), null);
    this.ctx.emit('run.finished', { runId, kind: 'scenario', status: 'cancelled', error: 'The run was cancelled' });
    this.pump();
    return true;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const w of [...this.waiting]) await this.cancel(w.runId);
    for (const a of this.active.values()) a.session.cancel();
    await Promise.all(this.finished);
  }
}
