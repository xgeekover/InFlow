import { createHash } from 'node:crypto';
import { evaluateGroup, runAssertions } from '../core/condition.ts';
import { globMatch } from '../core/glob.ts';
import { GraphIndex } from '../core/graph.ts';
import { applyMapping } from '../core/mapping.ts';
import { getPath } from '../core/path.ts';
import { schemaAssertion } from '../core/schema.ts';
import { checkIntegrity, type IntegrityItem, percentile } from '../core/stats.ts';
import {
  renderPayload,
  renderRecord,
  renderText,
  renderValue,
  type Scope,
  toText,
  unknownPaths,
} from '../core/template.ts';
import type {
  AssertionResult,
  ConditionGroup,
  ConfigRecord,
  Definitions,
  Environment,
  FlowNode,
  NodeOf,
  Scenario,
  StepResult,
  TraceMessage,
} from '../shared/model.ts';
import { within } from './abort.ts';
import { type ChannelPort, RealSystemActs } from './channel-port.ts';
import type { Journal, JournalEntry } from './journal.ts';
import { maskHeaders } from './masking.ts';
import type { Recorder, Services, StepRecord } from './services.ts';
import type { ExecuteResult } from './types.ts';

export interface RunnerDeps {
  runId: string;
  scenario: Pick<Scenario, 'variables' | 'graph'>;
  /** Given by whoever started the run; steps read it as `input`. */
  input?: Record<string, unknown>;
  correlationId?: string;
  services: Services;
  /** Without one, a run cannot continue after a restart. */
  recorder?: Recorder;
  environment: Environment;
  defs: Definitions;
  journal: Journal;
  /** Messages before this moment came before every connection was ready, so nobody could receive them. */
  since: number;
  port(channelId: string): ChannelPort;
  onStep(result: StepResult): void;
  signal: AbortSignal;
}

/** State of one branch. `scope` is shared between parallel branches; the rest belongs to the branch. */
interface Branch {
  scope: Scope;
  last: unknown;
  correlationId: string;
  loop: { index: number; item: unknown } | null;
  iteration: string;
}

/** Where a branch stopped. */
type Stop = { at: 'end' } | { at: 'join'; id: string } | { at: 'loop'; id: string };

interface Outcome {
  message?: string;
  assertions?: AssertionResult[];
  data?: unknown;
  attempts?: number;
  skipped?: boolean;
  /** Error text; the step fails when present. */
  error?: string;
  /** What later steps can use. */
  last?: unknown;
  vars?: Record<string, unknown>;
  note?: unknown;
}

class StepFailed extends Error {}

/** Steps that change something outside. What they depend on is saved before, and their result right after. */
const EFFECTS: FlowNode['kind'][] = ['action', 'file', 'workflow', 'pipeline', 'line', 'load'];
const ANNOUNCED: FlowNode['kind'][] = [...EFFECTS, 'expect', 'verify', 'delay'];

/** The same place in the same run always gets the same ID, also after a restart. */
export function derivedId(...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\u0000')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const INTERRUPTED = 'The app stopped in the middle of this step, and it is set to never run twice. Check what it did.';

const SAMPLE = 20;
const YIELD_MS = 20;

/** Executes a scenario graph. It works only with ports, so it cannot tell protocols apart. */
export class ScenarioRunner {
  private readonly deps: RunnerDeps;
  private readonly index: GraphIndex;
  private failures = 0;
  private signal: AbortSignal;
  private yielded = performance.now();
  private readonly root: string;
  /** Records on their way to the disk. */
  private saving = new Set<Promise<void>>();

  constructor(deps: RunnerDeps) {
    this.deps = deps;
    this.index = new GraphIndex(deps.scenario.graph);
    this.signal = deps.signal;
    this.root = deps.correlationId ?? derivedId(deps.runId);
  }

  async run(): Promise<{ status: 'passed' | 'failed'; error: string; scope: Scope; last: unknown }> {
    const start = this.index.start();
    if (!start) throw new Error('The scenario has no start node');
    // Variables may hold `{{$uuid}}` or the time, so they are remembered like the result of a step.
    const known = this.deps.recorder?.recall('@variables');
    const variables =
      known?.vars ??
      renderRecord(this.deps.scenario.variables, { env: this.deps.environment.variables, input: this.deps.input });
    if (!known) this.keep('@variables', { vars: variables });
    const branch: Branch = {
      scope: { ...variables, input: this.deps.input ?? {} },
      last: null,
      correlationId: this.root,
      loop: null,
      iteration: '',
    };
    try {
      await this.runFrom(start.id, branch, null);
    } catch (e) {
      if (!(e instanceof StepFailed)) throw e;
      await this.settled().catch(() => {});
      return { status: 'failed', error: e.message, scope: branch.scope, last: branch.last };
    }
    await this.settled();
    return {
      status: this.failures > 0 ? 'failed' : 'passed',
      error: this.failures > 0 ? 'A step failed' : '',
      scope: this.view(branch),
      last: branch.last,
    };
  }

  // ---- memory ------------------------------------------------------------------------------

  private keep(key: string, record: StepRecord): Promise<void> {
    if (!this.deps.recorder) return Promise.resolve();
    const saved = this.deps.recorder.record(key, record);
    this.saving.add(saved);
    // A failed write surfaces in `settled`, before anything depends on it.
    saved.then(
      () => this.saving.delete(saved),
      () => {},
    );
    return saved;
  }
  private async settled(): Promise<void> {
    if (this.saving.size > 0) await Promise.all(this.saving);
  }
  private apply(branch: Branch, r: Pick<StepRecord, 'last' | 'vars'>) {
    if ('last' in r) branch.last = r.last;
    if (r.vars) Object.assign(branch.scope, r.vars);
  }

  private async runFrom(startId: string | undefined, branch: Branch, loopId: string | null): Promise<Stop> {
    let id = startId;
    while (id !== undefined) {
      await this.breathe();
      this.signal.throwIfAborted();
      if (id === loopId) return { at: 'loop', id };
      const node = this.index.nodes.get(id)!;
      if (node.kind === 'join') return { at: 'join', id };
      if (node.kind === 'end') {
        await this.step(node, branch, async () =>
          node.data.outcome === 'fail' ? { error: node.label || 'The scenario reached a failing end' } : {},
        );
        return { at: 'end' };
      }
      if (node.kind === 'condition') {
        const { note } = await this.step(node, branch, async () => {
          const taken = evaluateGroup(node.data.when, this.view(branch));
          return { message: String(taken), note: taken };
        });
        id = this.index.next(id, note ? 'true' : 'false')[0];
      } else if (node.kind === 'fork') {
        const stop = await this.fork(node, branch, loopId);
        if (stop.at !== 'join') return stop;
        id = this.index.next(stop.id)[0];
      } else if (node.kind === 'loop') {
        const ended = await this.loop(node, branch);
        if (ended) return { at: 'end' };
        id = this.index.next(id, 'done')[0];
      } else {
        const { via } = await this.step(node, branch, () => this.perform(node, branch));
        id = this.index.next(id, via)[0];
      }
    }
    return { at: 'end' };
  }

  /** Steps that never wait would otherwise keep timers, cancelling and other requests from running. */
  private async breathe(): Promise<void> {
    if (performance.now() - this.yielded < YIELD_MS) return;
    await new Promise((resolve) => setImmediate(resolve));
    this.yielded = performance.now();
  }

  private async fork(node: NodeOf<'fork'>, branch: Branch, loopId: string | null): Promise<Stop> {
    const targets = this.index.next(node.id);
    await this.step(node, branch, async () => ({ message: `${targets.length} branches` }));
    // Every branch finishes before a failure is raised, so nothing keeps running in the background.
    const results = await Promise.allSettled(targets.map((t) => this.runFrom(t, { ...branch }, loopId)));
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    const joined = results.map((r) => (r as PromiseFulfilledResult<Stop>).value).find((s) => s.at === 'join');
    return joined ?? { at: 'end' };
  }

  /** Returns true when an end node inside the body stopped the scenario. */
  private async loop(node: NodeOf<'loop'>, branch: Branch): Promise<boolean> {
    const { data } = node;
    const body = this.index.next(node.id, 'body')[0];
    const { note } = await this.step(node, branch, async () => {
      if (data.kind === 'each') {
        const list = listItems(renderValue(data.list, this.view(branch)), data.list);
        return { message: `${list.length}`, note: list };
      }
      return { message: data.kind === 'while' ? 'while' : `${data.count}` };
    });
    const items = data.kind === 'each' ? ((note as unknown[] | undefined) ?? []) : null;
    const total = items ? items.length : data.kind === 'count' ? data.count : data.maxIterations;
    const parallel = data.kind === 'while' ? 1 : Math.min(data.concurrency, Math.max(total, 1));
    let next = 0;
    let ended = false;
    let satisfied = false;
    let failure: unknown = null;
    const worker = async () => {
      while (next < total && !ended && failure === null) {
        this.signal.throwIfAborted();
        const index = next++;
        const own: Branch = {
          // Overlapping iterations get their own variables; sequential ones build on each other.
          scope: parallel > 1 ? { ...branch.scope } : branch.scope,
          last: branch.last,
          correlationId: data.newCorrelation
            ? derivedId(this.root, node.id, branch.iteration, `${index}`)
            : branch.correlationId,
          loop: { index, item: items ? items[index] : index },
          iteration: branch.iteration ? `${branch.iteration}.${index}` : `${index}`,
        };
        if (data.kind === 'while') {
          const key = `${node.id}@${own.iteration}?`;
          const known = this.deps.recorder?.recall(key);
          const again = known ? known.note === true : evaluateGroup(data.when, this.view(own));
          if (!known) this.keep(key, { note: again });
          if (!again) {
            satisfied = true;
            return;
          }
        }
        const stop = await this.runFrom(body, own, node.id);
        if (parallel === 1) branch.last = own.last;
        if (stop.at === 'end') ended = true;
      }
    };
    await Promise.all(
      Array.from({ length: parallel }, () =>
        worker().catch((e) => {
          failure ??= e;
        }),
      ),
    );
    if (failure) throw failure;
    if (data.kind === 'while' && !ended && !satisfied) {
      const own: Branch = { ...branch, loop: { index: total, item: total } };
      if (evaluateGroup(data.when, this.view(own)))
        await this.step(node, branch, async () => ({ error: `The condition still holds after ${total} iterations` }));
    }
    return ended;
  }

  private view(branch: Branch): Scope {
    const last = branch.last as Record<string, unknown> | null;
    return {
      ...branch.scope,
      last,
      // Shortcuts so an assertion can say `payload.status` instead of `last.payload.status`.
      ...(last && typeof last === 'object'
        ? {
            payload: last.payload,
            status: last.status,
            headers: last.headers,
            durationMs: last.durationMs,
            count: last.count,
            address: last.address,
          }
        : {}),
      env: this.deps.environment.variables,
      run: { id: this.deps.runId },
      loop: branch.loop,
      correlationId: branch.correlationId,
    };
  }

  private async step(
    node: FlowNode,
    branch: Branch,
    action: () => Promise<Outcome>,
  ): Promise<{ via: 'out' | 'error'; note?: unknown }> {
    const { recorder } = this.deps;
    const key = `${node.id}@${branch.iteration}`;
    const known = recorder?.recall(key);
    if (known) {
      this.apply(branch, known);
      if (known.failed) this.failures++;
      return { via: known.via ?? 'out', note: known.note };
    }
    const effect = EFFECTS.includes(node.kind);
    if (recorder && effect) {
      await this.settled();
      if (!node.repeatable && recorder.interrupted(key)) action = async () => ({ error: INTERRUPTED });
      else if (!node.repeatable) await recorder.begin(key);
    }
    const startedAt = Date.now();
    const t0 = performance.now();
    const base = {
      nodeId: node.id,
      kind: node.kind,
      label: node.label,
      iteration: branch.iteration,
      startedAt,
      correlationId: branch.correlationId,
    };
    // Loops can run hundreds of thousands of steps, so only slow ones announce that they started.
    if (ANNOUNCED.includes(node.kind))
      this.deps.onStep({ ...base, status: 'running', durationMs: 0, attempts: 0, message: '', assertions: [] });
    let outcome: Outcome;
    try {
      outcome = await action();
    } catch (e) {
      if (this.signal.aborted) throw this.signal.reason;
      if (e instanceof RealSystemActs) outcome = { skipped: true, message: e.message };
      else outcome = { error: (e as Error).message || String(e) };
    }
    const assertions = outcome.assertions ?? [];
    const broken = assertions.filter((a) => !a.passed);
    const error =
      outcome.error ??
      (broken.length > 0
        ? broken.map((a) => `${a.name}: expected ${a.expected}, got ${a.actual}`).join('; ')
        : undefined);
    const handled = error !== undefined && this.index.next(node.id, 'error').length > 0;
    this.apply(branch, outcome);
    this.deps.onStep({
      ...base,
      status: outcome.skipped ? 'skipped' : error === undefined ? 'passed' : 'failed',
      durationMs: performance.now() - t0,
      attempts: outcome.attempts ?? 1,
      message: error ?? outcome.message ?? '',
      assertions,
      ...(outcome.data === undefined ? {} : { data: outcome.data }),
      ...(handled ? { handled } : {}),
    });
    const record: StepRecord = {
      ...('last' in outcome ? { last: outcome.last } : {}),
      ...(outcome.vars ? { vars: outcome.vars } : {}),
      ...(outcome.note === undefined ? {} : { note: outcome.note }),
    };
    let via: 'out' | 'error' = 'out';
    if (error !== undefined) {
      if (handled) {
        via = 'error';
        record.vars = { ...record.vars, error: { message: error, step: node.label || node.kind } };
        branch.scope.error = record.vars.error;
      } else {
        this.failures++;
        record.failed = true;
        // Not recorded: continuing this run later means trying the failed step again.
        if (!node.continueOnFail) throw new StepFailed(`${node.label || node.kind}: ${error}`);
      }
    }
    const saved = this.keep(key, { ...record, via });
    if (effect) await saved;
    return { via, note: outcome.note };
  }

  private perform(node: FlowNode, branch: Branch): Promise<Outcome> {
    switch (node.kind) {
      case 'action':
        return this.action(node, branch);
      case 'expect':
        return this.expect(node, branch);
      case 'verify':
        return this.verify(node, branch);
      case 'assert':
        return Promise.resolve({ assertions: runAssertions(node.data.assertions, this.view(branch)) });
      case 'map': {
        const mapping = this.deps.defs.mappings.find((m) => m.id === node.data.mappingId);
        if (!mapping) return Promise.resolve({ error: 'The mapping does not exist' });
        const view = this.view(branch);
        const payload = applyMapping(mapping, renderValue(node.data.input, view), view);
        const target = this.deps.defs.schemas.find((s) => s.id === mapping.targetSchemaId);
        return Promise.resolve({
          vars: { [node.data.saveAs]: payload },
          data: { payload: payload },
          ...(target ? { assertions: [schemaAssertion(target, payload)] } : {}),
        });
      }
      case 'set': {
        const vars: Record<string, unknown> = {};
        // A later value may use an earlier one of the same step.
        for (const [k, v] of Object.entries(node.data.values))
          vars[k] = renderValue(v, { ...this.view(branch), ...vars });
        return Promise.resolve({ vars });
      }
      case 'delay':
        return this.sleep(node.data.ms).then(() => ({}));
      case 'fault': {
        const port = this.deps.port(node.data.channelId);
        if (node.data.action === 'clear') return port.clearFaults().then(() => ({ message: 'cleared' }));
        if (!node.data.spec) return Promise.resolve({ error: 'No fault is chosen' });
        return port.injectFault(node.data.spec).then(() => ({ message: node.data.spec!.kind }));
      }
      case 'file':
        return this.file(node, branch);
      case 'workflow':
        return this.workflow(node, branch);
      case 'pipeline':
        return this.service(node, branch, (signal) => {
          const { pipelineId, action, targetNodeId, spec, timeoutMs } = node.data;
          return this.deps.services.pipeline({ pipelineId, action, targetNodeId, spec, timeoutMs }, signal);
        });
      case 'line':
        return this.service(node, branch, (signal) => {
          const { lineId, action, timeoutMs } = node.data;
          return this.deps.services.line({ lineId, action, timeoutMs }, signal);
        });
      case 'load':
        return this.service(node, branch, (signal) =>
          this.deps.services.load({ loadTestId: node.data.loadTestId }, signal),
        );
      default:
        return Promise.resolve({});
    }
  }

  // ---- files, workflows and the other engines -----------------------------------------------

  private async file(node: NodeOf<'file'>, branch: Branch): Promise<Outcome> {
    const { data } = node;
    const view = this.view(branch);
    const writes = data.operation === 'write' || data.operation === 'append';
    const path = renderText(data.path, view);
    const result = await this.deps.services.file(
      {
        operation: data.operation,
        format: data.format,
        path,
        target: renderText(data.target, view),
        delimiter: data.delimiter,
        header: data.header,
        encoding: data.encoding,
        ...(writes ? { content: renderPayload(data.content, view, data.format !== 'text') } : {}),
      },
      this.signal,
    );
    const last = { payload: result, status: 'ok', address: path };
    return {
      last,
      ...(data.saveAs ? { vars: { [data.saveAs]: last } } : {}),
      message: `${data.operation} ${path}`,
      data: { payload: result },
    };
  }

  private async workflow(node: NodeOf<'workflow'>, branch: Branch): Promise<Outcome> {
    const { data } = node;
    const view = this.view(branch);
    let late = false;
    let result: Awaited<ReturnType<Services['workflow']>>;
    try {
      result = await within(this.signal, data.timeoutMs, (signal) => {
        signal.addEventListener('abort', () => {
          late = true;
        });
        return this.deps.services.workflow(
          {
            workflowId: data.workflowId,
            input: Object.fromEntries(Object.entries(data.input).map(([k, v]) => [k, renderValue(v, view)])),
            wait: data.wait,
            correlationId: branch.correlationId,
            requestKey: `${this.deps.runId}/${node.id}/${branch.iteration}`,
          },
          signal,
        );
      });
    } catch (e) {
      this.signal.throwIfAborted();
      if (late) return { error: `The workflow did not finish within ${data.timeoutMs} ms` };
      throw e;
    }
    const last = { payload: result.output, status: result.status, runId: result.runId, error: result.error };
    const scope = { ...view, last, payload: last.payload, status: last.status };
    return {
      last,
      ...(data.saveAs ? { vars: { [data.saveAs]: last } } : {}),
      assertions: runAssertions(data.assertions, scope),
      message: result.status,
      data: { runId: result.runId, payload: result.output },
      ...(data.wait && result.status !== 'passed' && data.assertions.length === 0
        ? { error: result.error || `The workflow ended as ${result.status}` }
        : {}),
    };
  }

  /** Steps that drive another engine answer with figures, and the checks are about those figures. */
  private async service(
    node: NodeOf<'pipeline'> | NodeOf<'line'> | NodeOf<'load'>,
    branch: Branch,
    ask: (signal: AbortSignal) => Promise<Record<string, unknown>>,
  ): Promise<Outcome> {
    const figures = await ask(this.signal);
    const last = { payload: figures, status: 'ok' };
    const { assertions, saveAs } = node.data;
    return {
      last,
      ...(saveAs ? { vars: { [saveAs]: last } } : {}),
      assertions: runAssertions(assertions, { ...this.view(branch), last, payload: figures, ...figures }),
      message: 'action' in node.data ? node.data.action : '',
      data: { payload: figures },
    };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(this.signal.reason);
      };
      const timer = setTimeout(() => {
        this.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      this.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ---- action ------------------------------------------------------------------------------

  private async action(node: NodeOf<'action'>, branch: Branch): Promise<Outcome> {
    const { data } = node;
    const port = this.deps.port(data.channelId);
    const view = this.view(branch);
    const format = port.channel.codec.format;
    const structured = port.manifest.payload === 'native' || format === 'json' || format === 'schema';
    const params: ConfigRecord = Object.fromEntries(
      Object.entries(data.params).map(([k, v]) => [k, typeof v === 'string' ? renderText(v, view) : v]),
    );
    const request = {
      operation: data.operation,
      address: renderText(data.address, view),
      params,
      headers: renderRecord(data.headers, view),
      payload: renderPayload(data.payload, view, structured),
      correlationId: branch.correlationId,
      timeoutMs: data.timeoutMs,
    };
    const schema = data.responseSchemaId
      ? this.deps.defs.schemas.find((s) => s.id === data.responseSchemaId)
      : undefined;
    const checksStatus = data.assertions.some((a) => /^\W*(last\.)?status\b/.test(a.left));
    const pollUntil = data.poll.timeoutMs > 0 ? performance.now() + data.poll.timeoutMs : 0;

    let attempts = 0;
    let delay = data.retry.delayMs;
    let saved: unknown = null;
    for (;;) {
      attempts++;
      let result: ExecuteResult | null = null;
      let error: string | undefined;
      let assertions: AssertionResult[] = [];
      try {
        result = await within(this.signal, data.timeoutMs, (signal) => port.execute(data.actor, request, signal));
        saved = { ...result, request: { address: request.address, payload: request.payload } };
        branch.last = saved;
        if (data.saveAs) branch.scope[data.saveAs] = saved;
        assertions = runAssertions(data.assertions, this.view(branch));
        if (schema) assertions.push(schemaAssertion(schema, result.payload));
        if (result.failed && !checksStatus) error = `The system answered with status ${result.status}`;
      } catch (e) {
        this.signal.throwIfAborted();
        if (e instanceof RealSystemActs) throw e;
        const failure = e as Error;
        error =
          failure.name === 'TimeoutError' || /due to timeout/.test(failure.message)
            ? `No answer within ${data.timeoutMs} ms`
            : failure.message;
      }
      const ok = error === undefined && assertions.every((a) => a.passed);
      const again = !ok && (pollUntil > performance.now() || (pollUntil === 0 && attempts < data.retry.attempts));
      if (!again) {
        return {
          attempts,
          assertions,
          message: result ? `${result.status} · ${result.durationMs.toFixed(1)} ms` : '',
          ...(error === undefined ? {} : { error }),
          data: {
            request: { address: request.address, payload: request.payload },
            response: result ? { ...result, headers: maskHeaders(result.headers), payload: result.payload } : null,
          },
          ...(saved ? { last: saved, ...(data.saveAs ? { vars: { [data.saveAs]: saved } } : {}) } : {}),
        };
      }
      if (pollUntil > 0) await this.sleep(Math.max(0, Math.min(data.poll.intervalMs, pollUntil - performance.now())));
      else {
        await this.sleep(delay);
        delay = Math.min(delay * data.retry.backoff, 600_000);
      }
    }
  }

  // ---- expect ------------------------------------------------------------------------------

  private async expect(node: NodeOf<'expect'>, branch: Branch): Promise<Outcome> {
    const { data } = node;
    const port = this.deps.port(data.channelId);
    const address = renderText(data.address, this.view(branch));
    const query = {
      channelId: data.channelId,
      ...port.observation(data.observe),
      ...(data.matchCorrelation && port.correlates ? { correlationId: branch.correlationId } : {}),
    };
    // A misspelled variable would skip every message; only fields of the message may be missing.
    const unknown = data.where.items
      .flatMap((c) => unknownPaths(c.right, this.view(branch)))
      .filter((path) => !/^(payload|headers|address|operation|status)\b/.test(path));
    if (unknown.length > 0) return { error: `The filter uses a value that does not exist: ${unknown.join(', ')}` };
    const found: JournalEntry[] = [];
    let scanned = 0;
    const view = this.view(branch);
    const t0 = performance.now();
    await this.deps.journal.waitUntil(
      () => {
        const entries = this.deps.journal.entries(query);
        for (; scanned < entries.length && found.length < data.count; scanned++) {
          const entry = entries[scanned]!;
          if (entry.consumed || !globMatch(address, entry.message.address)) continue;
          if (
            data.where.items.length > 0 &&
            !evaluateGroup(data.where, { ...view, ...messageScope(entry.message) }, 'skip')
          )
            continue;
          entry.consumed = true;
          found.push(entry);
        }
        return found.length >= data.count ? true : undefined;
      },
      data.timeoutMs,
      this.signal,
    );
    const first = found[0]?.message;
    if (found.length < data.count)
      return {
        error: `Expected ${data.count} message(s) within ${data.timeoutMs} ms, saw ${found.length}`,
        data: { count: found.length },
      };
    const saved = {
      ...messageScope(first!),
      count: found.length,
      durationMs: performance.now() - t0,
      messages: found.slice(0, 1000).map((e) => e.message.payload),
    };
    branch.last = saved;
    if (data.saveAs) branch.scope[data.saveAs] = saved;
    // Every message has to pass, not only the first; the result names the first one that does not.
    const after = this.view(branch);
    const perMessage = found.map((e) => {
      const one = messageScope(e.message);
      return runAssertions(data.assertions, { ...after, ...one, last: { ...saved, ...one } });
    });
    const assertions = data.assertions.map((_, i) => {
      const bad = perMessage.findIndex((results) => !results[i]!.passed);
      const shown = perMessage[Math.max(bad, 0)]![i]!;
      return bad > 0 ? { ...shown, name: `${shown.name} (#${bad + 1})` } : shown;
    });
    const schema = data.schemaId ? this.deps.defs.schemas.find((s) => s.id === data.schemaId) : undefined;
    if (schema) {
      const bad = found.map((e) => schemaAssertion(schema, e.message.payload)).find((a) => !a.passed);
      assertions.push(bad ?? schemaAssertion(schema, first!.payload));
    }
    return {
      last: saved,
      ...(data.saveAs ? { vars: { [data.saveAs]: saved } } : {}),
      assertions,
      message: `${found.length} · ${first!.address}${data.matchCorrelation && !port.correlates ? ' · any correlation ID' : ''}`,
      data: { address: first!.address, payload: first!.payload },
    };
  }

  // ---- verify ------------------------------------------------------------------------------

  private async verify(node: NodeOf<'verify'>, branch: Branch): Promise<Outcome> {
    const { data } = node;
    const view = this.view(branch);
    const collect = (
      end: 'from' | 'to',
      channelId: string,
      side: 'received' | 'emitted' | 'sent',
      address: string,
      key: string,
      where: ConditionGroup,
    ): IntegrityItem[] => {
      const port = this.deps.port(channelId);
      return this.deps.journal
        .entries({ channelId, ...(end === 'from' ? port.origin(side) : port.observation(side)) })
        .filter((e) => globMatch(address, e.message.address) && (end === 'to' || e.message.ts >= this.deps.since))
        .filter(
          (e) => where.items.length === 0 || evaluateGroup(where, { ...view, ...messageScope(e.message) }, 'skip'),
        )
        .map((e) => ({ key: keyOf(e.message, key), ts: e.message.ts }))
        .sort((a, b) => a.ts - b.ts);
    };
    const now = () => performance.timeOrigin + performance.now();
    const compare = (until: number) =>
      checkIntegrity(
        collect('from', data.fromChannelId, data.fromSide, data.fromAddress, data.fromKey, data.fromWhere).filter(
          (m) => m.ts <= until,
        ),
        collect('to', data.toChannelId, data.toSide, data.toAddress, data.toKey, data.toWhere),
      );
    // Comparing is O(n), so it runs a few times a second rather than on every batch.
    const deadline = performance.now() + data.timeoutMs;
    let until = now();
    let result = compare(until);
    while ((result.sent === 0 || result.missing.length > data.maxMissing) && performance.now() < deadline) {
      await this.sleep(150);
      until = now();
      result = compare(until);
    }
    // Late duplicates arrive after the last expected message. What is sent meanwhile, for example by a
    // generator, may still be on its way and is not part of this check.
    await this.sleep(Math.min(300, data.timeoutMs));
    result = compare(until);
    const list = (keys: string[]) =>
      keys.length ? ` (${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ', …' : ''})` : '';
    const sorted = [...result.latencies].sort((a, b) => a - b);
    const latency = percentile(sorted, data.percentile);
    const assertions: AssertionResult[] = [
      { name: 'sent', passed: result.sent > 0, expected: '> 0', actual: `${result.sent}` },
      // Messages that cannot be told apart cannot be checked, so they must not count as delivered.
      ...(result.unkeyed > 0
        ? [{ name: 'sent without a key', passed: false, expected: '0', actual: `${result.unkeyed}` }]
        : []),
      {
        name: 'missing',
        passed: result.missing.length <= data.maxMissing,
        expected: `<= ${data.maxMissing}`,
        actual: `${result.missing.length}${list(result.missing)}`,
      },
      {
        name: 'duplicates',
        passed: result.duplicates.reduce((n, d) => n + d.count, 0) <= data.maxDuplicates,
        expected: `<= ${data.maxDuplicates}`,
        actual: `${result.duplicates.reduce((n, d) => n + d.count, 0)}${list(result.duplicates.map((d) => d.key))}`,
      },
    ];
    if (data.ordered)
      assertions.push({
        name: 'out of order',
        passed: result.outOfOrder === 0,
        expected: '0',
        actual: `${result.outOfOrder}`,
      });
    if (data.maxLatencyMs > 0)
      assertions.push({
        name: `p${data.percentile} latency`,
        passed: latency <= data.maxLatencyMs,
        expected: `<= ${data.maxLatencyMs} ms`,
        actual: `${latency.toFixed(1)} ms`,
      });
    return {
      assertions,
      message: `${result.sent} → ${result.received} · p${data.percentile} ${latency.toFixed(1)} ms`,
      data: {
        sent: result.sent,
        received: result.received,
        missing: result.missing.slice(0, SAMPLE),
        duplicates: result.duplicates.slice(0, SAMPLE),
        unexpected: result.unexpected.slice(0, SAMPLE),
        outOfOrder: result.outOfOrder,
        latencyMs: latency,
      },
    };
  }
}

/** `orderNo` or `payload.orderNo` from the body, `headers.x` from the headers, or the correlation ID. */
function keyOf(m: TraceMessage, key: string): string {
  if (!key) return m.correlationId;
  return toText(getPath(m.payload, key) ?? getPath(messageScope(m), key));
}

/** A JSON array, an array value, or text with commas. */
function listItems(value: unknown, template: string): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null) throw new Error(`The list does not exist: ${template}`);
  if (typeof value === 'object') throw new Error(`Not a list: ${template}`);
  const text = toText(value).trim();
  if (text.startsWith('[')) {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
  }
  return text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function messageScope(m: TraceMessage) {
  return { payload: m.payload, headers: m.headers, address: m.address, operation: m.operation, status: m.status };
}
