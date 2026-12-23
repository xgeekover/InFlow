import { create } from 'zustand';
import type { MonitorSnapshot, NodeProgress } from '../../shared/ipc.ts';
import type { RunStatus } from '../../shared/model.ts';
import { call } from './api.ts';

export type Page =
  | 'monitor'
  | 'workflow'
  | 'pipeline'
  | 'designer'
  | 'lines'
  | 'loads'
  | 'systems'
  | 'interfaces'
  | 'environments'
  | 'runs'
  | 'settings';
/** What is open on the pages that show one item of many. */
export type OpenKind = 'scenarios' | 'workflows' | 'pipelines' | 'lines' | 'loadTests';
export interface RunView {
  runId: string;
  /** The scenario or workflow it runs. */
  subjectId: string;
  status: RunStatus;
  error: string;
  messages: number;
  elapsedMs: number;
  nodes: Record<string, NodeProgress>;
}
interface Toast {
  id: number;
  kind: 'ok' | 'bad';
  text: string;
}
interface State {
  page: Page;
  open: Partial<Record<OpenKind, string | null>>;
  environmentId: string | null;
  selectedRun: string | null;
  /** What a run opens with, when it is not its overview. */
  runView: 'failed' | null;
  monitorTab: 'performance' | 'errors';
  runs: Record<string, RunView>;
  /** The newest run of each scenario and workflow that was started here. */
  latest: Record<string, string>;
  monitor: MonitorSnapshot | null;
  /** Streams of the app that cannot start, with the reason. */
  problems: Record<string, string>;
  host: { state: string; reason: string };
  toasts: Toast[];
  /** Asked before leaving a page that has unsaved work. */
  guard: (() => boolean) | null;
  pending: (() => void) | null;
  go(page: Page, after?: () => void): void;
  set(changes: Partial<State>): void;
}

export const useStore = create<State>((set) => ({
  page: (localStorage.getItem('page') as Page | null) ?? 'designer',
  open: {},
  environmentId: localStorage.getItem('environment'),
  selectedRun: null,
  runView: null,
  monitorTab: 'performance',
  runs: {},
  latest: {},
  monitor: null,
  problems: {},
  host: { state: 'ready', reason: '' },
  toasts: [],
  guard: null,
  pending: null,
  go: (page, after) => {
    leave(() => {
      localStorage.setItem('page', page);
      set({ page });
      after?.();
    });
  },
  set: (changes) => {
    if (changes.environmentId) localStorage.setItem('environment', changes.environmentId);
    set(changes);
  },
}));

/** Runs `next` now, or after the user agrees to lose unsaved changes. */
export function leave(next: () => void) {
  const { guard } = useStore.getState();
  if (guard?.()) useStore.setState({ pending: next });
  else next();
}
export const show = (kind: OpenKind, id: string | null) =>
  useStore.setState((s) => ({ open: { ...s.open, [kind]: id } }));
/** `failed` goes straight to the steps that failed. */
export const openRun = (runId: string, runView: State['runView'] = null) =>
  useStore.getState().go('runs', () => useStore.setState({ selectedRun: runId, runView }));

let toastId = 0;
export function toast(kind: Toast['kind'], text: string) {
  const id = ++toastId;
  useStore.setState((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, text }] }));
  setTimeout(() => dismiss(id), kind === 'ok' ? 2500 : 8000);
}
export const dismiss = (id: number) => useStore.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }));

const MAX_RUNS = 50;
const blank = (runId: string): RunView => ({
  runId,
  subjectId: '',
  status: 'running',
  error: '',
  messages: 0,
  elapsedMs: 0,
  nodes: {},
});
/** Events may overtake the answer to `run.start`, so an unknown run is kept until it is claimed. */
function update(runId: string, make: (run: RunView) => Partial<RunView>) {
  useStore.setState((s) => {
    const run = s.runs[runId] ?? blank(runId);
    const runs = { ...s.runs, [runId]: { ...run, ...make(run) } };
    const ids = Object.keys(runs);
    if (ids.length > MAX_RUNS) delete runs[ids.find((id) => runs[id]!.status !== 'running' && id !== runId) ?? ''];
    return { runs };
  });
}
export async function claimRun(runId: string, subjectId: string) {
  update(runId, () => ({ subjectId }));
  useStore.setState((s) => ({ latest: { ...s.latest, [subjectId]: runId } }));
  // It may have ended before anybody asked for its events.
  const { run } = await call('run.get', { runId });
  if (run.status === 'running' || run.status === 'queued') return;
  update(runId, () => ({
    status: run.status,
    error: run.summary?.firstError ?? '',
    elapsedMs: (run.finishedAt ?? run.startedAt) - run.startedAt,
    messages: run.summary?.messages ?? 0,
  }));
  if (run.kind === 'workflow') void fillSteps(runId);
}
/** A workflow is often over before the first progress report, so its steps are read from the history. */
async function fillSteps(runId: string) {
  const { items } = await call('run.steps', { runId, limit: 1000 });
  const nodes: Record<string, NodeProgress> = {};
  for (const s of items) {
    nodes[s.nodeId] ??= { running: 0, passed: 0, failed: 0, skipped: 0, lastMs: 0, message: '' };
    const n = nodes[s.nodeId]!;
    if (s.status !== 'running') n[s.status]++;
    n.lastMs = s.durationMs;
    n.message = s.message;
  }
  update(runId, () => ({ nodes }));
}
export const useRunOf = (subjectId: string) => useStore((s) => s.runs[s.latest[subjectId] ?? ''] ?? null);

/** One subscription for the whole app, set up before React renders. */
export function listenToHost(onChanged: (what: 'run' | 'endpoint') => void) {
  // Hundreds of workflows can end within one second.
  let waiting = false;
  const runsChanged = () => {
    if (waiting) return;
    waiting = true;
    setTimeout(() => {
      waiting = false;
      onChanged('run');
    }, 500);
  };
  window.inloop.on('run.progress', (e) =>
    update(e.runId, (run) => ({
      messages: e.messages,
      elapsedMs: e.elapsedMs,
      nodes: { ...run.nodes, ...e.nodes },
    })),
  );
  window.inloop.on('run.finished', (e) => {
    if (e.kind === 'scenario' || useStore.getState().runs[e.runId])
      update(e.runId, () => ({ status: e.status, error: e.error }));
    if (e.kind === 'workflow' && useStore.getState().runs[e.runId]) void fillSteps(e.runId).catch(() => {});
    runsChanged();
  });
  window.inloop.on('monitor', (monitor) =>
    useStore.setState((s) => {
      const up = monitor.streams.filter((x) => s.problems[x.pipelineId] !== undefined);
      if (up.length === 0) return { monitor };
      const problems = { ...s.problems };
      for (const x of up) delete problems[x.pipelineId];
      return { monitor, problems };
    }),
  );
  window.inloop.on('pipeline.problem', (e) =>
    useStore.setState((s) => ({ problems: { ...s.problems, [e.pipelineId]: e.error } })),
  );
  window.inloop.on('endpoint.status', () => onChanged('endpoint'));
  window.inloop.on('host.status', (e) => {
    useStore.setState((s) => ({
      host: e,
      monitor: e.state === 'ready' ? s.monitor : null,
      // The engine that was running them is gone.
      runs:
        e.state === 'ready'
          ? s.runs
          : Object.fromEntries(
              Object.entries(s.runs).map(([id, r]) => [
                id,
                r.status === 'running' ? { ...r, status: 'aborted' as const, error: e.reason } : r,
              ]),
            ),
    }));
    onChanged('run');
    onChanged('endpoint');
  });
}
