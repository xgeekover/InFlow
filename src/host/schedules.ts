import { Cron } from 'croner';
import type { Schedule, Workflow } from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import type { HostContext } from './context.ts';
import type { WorkflowRuntime } from './workflows.ts';

const LAST = 'schedules';

/** The next times of a schedule, which is also how a wrong expression is found. */
export function nextTimes(schedule: Pick<Schedule, 'kind' | 'cron' | 'timezone' | 'everyMs'>, count: number): number[] {
  if (schedule.kind === 'interval')
    return Array.from({ length: count }, (_, i) => Date.now() + (i + 1) * schedule.everyMs);
  try {
    return cronOf(schedule)
      .nextRuns(count)
      .map((d) => d.getTime());
  } catch (e) {
    throw new AppError('invalidSchedule', (e as Error).message);
  }
}
const cronOf = (s: Pick<Schedule, 'cron' | 'timezone'>) =>
  new Cron(s.cron, { paused: true, ...(s.timezone ? { timezone: s.timezone } : {}) });

/** Node counts milliseconds of a timer in 31 bits. Anything longer would fire at once. */
const MAX_TIMER = 2 ** 31 - 1;
/** Calls at `from` plus every multiple of `ms` that is still to come. */
function every(ms: number, from: number, call: () => void): () => void {
  let timer: NodeJS.Timeout;
  const next = () => from + (Math.floor((Date.now() - from) / ms) + 1) * ms;
  const wait = (at: number) => {
    const left = at - Date.now();
    timer = setTimeout(
      () => {
        if (at - Date.now() > 0) return wait(at);
        wait(next());
        call();
      },
      Math.min(Math.max(left, 0), MAX_TIMER),
    );
  };
  wait(next());
  return () => clearTimeout(timer);
}

interface Active {
  text: string;
  stop(): void;
}

/** Starts workflows at their times. */
export class Schedules {
  private readonly ctx: HostContext;
  private readonly runtime: WorkflowRuntime;
  private readonly active = new Map<string, Active>();
  private last: Record<string, number> = {};
  private saving: Promise<void> = Promise.resolve();

  constructor(ctx: HostContext, runtime: WorkflowRuntime) {
    this.ctx = ctx;
    this.runtime = runtime;
  }

  async start(): Promise<void> {
    const kept = (await this.ctx.storage.settings())[LAST];
    this.last = kept && typeof kept === 'object' ? { ...(kept as Record<string, number>) } : {};
    await this.sync(true);
  }

  /** Follows the saved workflows. Schedules that did not change keep their rhythm. */
  async sync(first = false): Promise<void> {
    const workflows = (await this.ctx.storage.list('workflows')) as Workflow[];
    const wanted = new Map<string, { workflow: Workflow; schedule: Schedule }>();
    for (const workflow of workflows)
      for (const schedule of workflow.schedules)
        if (schedule.enabled) wanted.set(`${workflow.id}/${schedule.id}`, { workflow, schedule });
    for (const [key, a] of this.active)
      if (JSON.stringify(wanted.get(key)?.schedule) !== a.text) {
        a.stop();
        this.active.delete(key);
      }
    // What was switched off in between has missed nothing.
    for (const key of Object.keys(this.last)) if (!wanted.has(key)) delete this.last[key];
    for (const [key, { workflow, schedule }] of wanted) {
      if (this.active.has(key)) continue;
      try {
        this.activate(key, workflow.id, schedule, first);
      } catch (e) {
        // One wrong expression must not keep the others from running.
        this.problem(workflow.id, e as Error);
      }
    }
  }

  private activate(key: string, workflowId: string, schedule: Schedule, first: boolean) {
    const fire = () => this.fire(key, workflowId, schedule);
    const last = first ? this.last[key] : undefined;
    if (last !== undefined && schedule.missed === 'once') {
      const due =
        schedule.kind === 'interval' ? last + schedule.everyMs : cronOf(schedule).nextRun(new Date(last))?.getTime();
      if (due !== undefined && due <= Date.now()) fire();
    }
    // Counted from now on, also when it never fired.
    if (last === undefined) this.note(key);
    let stop: () => void;
    if (schedule.kind === 'interval') {
      stop = every(schedule.everyMs, last ?? Date.now(), fire);
    } else {
      const job = new Cron(schedule.cron, { ...(schedule.timezone ? { timezone: schedule.timezone } : {}) }, fire);
      stop = () => job.stop();
    }
    this.active.set(key, { text: JSON.stringify(schedule), stop });
  }

  private fire(key: string, workflowId: string, schedule: Schedule) {
    this.note(key);
    this.runtime.start({ workflowId, input: { ...schedule.input }, origin: 'schedule' }).catch((e) => {
      this.problem(workflowId, e as Error);
    });
  }
  /** Nobody waits for the answer, so this is the only place where it shows. */
  private problem(workflowId: string, { message }: Error) {
    const { ctx } = this;
    ctx.emit('workflow.schedule', { workflowId, error: message });
    void ctx.find('workflows', workflowId).then(
      ({ id, name }) => ctx.errors.add({ kind: 'workflow', id, name, runId: '' }, message),
      () => {},
    );
  }
  private note(key: string) {
    this.last[key] = Date.now();
    this.saving = this.saving.then(() => this.ctx.storage.setSetting(LAST, this.last)).catch(() => {});
  }

  async stop(): Promise<void> {
    for (const a of this.active.values()) a.stop();
    this.active.clear();
    await this.saving;
  }
}
