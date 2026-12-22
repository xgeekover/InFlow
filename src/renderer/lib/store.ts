import { create } from 'zustand';
import type { NodeProgress } from '../../shared/ipc.ts';
import type { RunStatus } from '../../shared/model.ts';

export type Page = 'designer' | 'systems' | 'interfaces' | 'environments' | 'runs' | 'settings';
export interface RunView {
  runId: string;
  scenarioId: string;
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
  scenarioId: string | null;
  environmentId: string | null;
  selectedRun: string | null;
  run: RunView | null;
  host: { state: string; reason: string };
  toasts: Toast[];
  /** Asked before leaving a page that has unsaved work. */
  guard: (() => boolean) | null;
  pending: (() => void) | null;
  go(page: Page, after?: () => void): void;
  set(changes: Partial<State>): void;
}

export const useStore = create<State>((set) => ({
  page: 'designer',
  scenarioId: null,
  environmentId: localStorage.getItem('environment'),
  selectedRun: null,
  run: null,
  host: { state: 'ready', reason: '' },
  toasts: [],
  guard: null,
  pending: null,
  go: (page, after) => {
    leave(() => {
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

let toastId = 0;
export function toast(kind: Toast['kind'], text: string) {
  const id = ++toastId;
  useStore.setState((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, text }] }));
  setTimeout(() => dismiss(id), kind === 'ok' ? 2500 : 8000);
}
export const dismiss = (id: number) => useStore.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }));

const blank = (runId: string): RunView => ({
  runId,
  scenarioId: '',
  status: 'running',
  error: '',
  messages: 0,
  elapsedMs: 0,
  nodes: {},
});
/** Events may overtake the answer to `run.start`, so an unknown run is kept until it is claimed. */
const runOf = (s: State, runId: string) => (s.run?.runId === runId ? s.run : blank(runId));
export const claimRun = (runId: string, scenarioId: string) =>
  useStore.setState((s) => ({ run: { ...runOf(s, runId), scenarioId } }));

/** One subscription for the whole app, set up before React renders. */
export function listenToHost(onChanged: (what: 'run' | 'endpoint') => void) {
  window.workbench.on('run.progress', (e) =>
    useStore.setState((s) => {
      const run = runOf(s, e.runId);
      return { run: { ...run, messages: e.messages, elapsedMs: e.elapsedMs, nodes: { ...run.nodes, ...e.nodes } } };
    }),
  );
  window.workbench.on('run.finished', (e) => {
    useStore.setState((s) => ({ run: { ...runOf(s, e.runId), status: e.status, error: e.error } }));
    onChanged('run');
  });
  window.workbench.on('endpoint.status', () => onChanged('endpoint'));
  window.workbench.on('host.status', (e) => {
    useStore.setState((s) => ({
      host: e,
      // The engine that was running it is gone.
      run:
        e.state !== 'ready' && s.run?.status === 'running' ? { ...s.run, status: 'aborted', error: e.reason } : s.run,
    }));
    onChanged('run');
    onChanged('endpoint');
  });
}
