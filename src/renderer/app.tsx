import {
  Activity,
  Boxes,
  Cable,
  Factory,
  FlaskConical,
  Gauge,
  Settings as Gear,
  History,
  Layers,
  Waves,
  Workflow,
  X,
} from 'lucide-react';
import { Component, Fragment, type ReactNode, useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Confirm } from '@/components/confirm.tsx';
import { Logo } from '@/components/logo.tsx';
import { LocaleProvider, useLocale } from '@/i18n/index.tsx';
import { useSettings } from '@/lib/queries.ts';
import { dismiss, type Page, toast, useStore } from '@/lib/store.ts';
import { cn } from '@/lib/utils.ts';
import { DesignerPage, PipelinePage, WorkflowPage } from '@/pages/designer/index.tsx';
import { EnvironmentsPage } from '@/pages/environments.tsx';
import { InterfacesPage } from '@/pages/interfaces.tsx';
import { LinesPage } from '@/pages/lines.tsx';
import { LoadsPage } from '@/pages/loads.tsx';
import { MonitorPage } from '@/pages/monitor.tsx';
import { RunsPage } from '@/pages/runs/index.tsx';
import { SettingsPage } from '@/pages/settings.tsx';
import { SystemsPage } from '@/pages/systems.tsx';

const PAGES: Record<Page, [typeof Boxes, () => ReactNode]> = {
  monitor: [Activity, MonitorPage],
  workflow: [Workflow, WorkflowPage],
  pipeline: [Waves, PipelinePage],
  designer: [FlaskConical, DesignerPage],
  lines: [Factory, LinesPage],
  loads: [Gauge, LoadsPage],
  runs: [History, RunsPage],
  systems: [Boxes, SystemsPage],
  interfaces: [Cable, InterfacesPage],
  environments: [Layers, EnvironmentsPage],
  settings: [Gear, SettingsPage],
};

const GROUPS: Partial<Record<Page, 'groupRun' | 'groupDefine'>> = { workflow: 'groupRun', systems: 'groupDefine' };

export function App() {
  const settings = useSettings();
  const theme = settings?.theme ?? localStorage.getItem('theme') ?? 'dark';
  const lang = settings?.language ?? 'ko';
  useEffect(() => {
    const dark = matchMedia('(prefers-color-scheme: dark)');
    const apply = () =>
      document.documentElement.classList.toggle('dark', theme === 'dark' || (theme === 'system' && dark.matches));
    apply();
    // The next start paints its first frame before the settings are there.
    localStorage.setItem('theme', theme);
    dark.addEventListener('change', apply);
    return () => dark.removeEventListener('change', apply);
  }, [theme]);
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  if (!settings) return null;
  return (
    <LocaleProvider lang={lang}>
      <Shell />
    </LocaleProvider>
  );
}

function Shell() {
  const { t } = useLocale();
  const page = useStore((s) => s.page);
  const host = useStore((s) => s.host);
  /** How many of each are running, shown beside the page they belong to. */
  const busy = useStore(
    useShallow((s): Partial<Record<Page, number>> => {
      const m = s.monitor;
      return m
        ? {
            workflow: m.workflows.active,
            pipeline: m.streams.length,
            designer: m.scenarios.active,
            lines: m.lines.length,
            loads: m.loads.length,
          }
        : {};
    }),
  );
  const errors = useStore((s) => s.monitor?.errors ?? 0);
  useEffect(() => window.inloop.on('workflow.schedule', (e) => toast('bad', `${t.error.schedule}: ${e.error}`)), [t]);
  const pending = useStore((s) => s.pending);
  useEffect(() => {
    // The main process turns this into a question before the window closes.
    const ask = (e: BeforeUnloadEvent) => {
      if (useStore.getState().guard?.()) e.preventDefault();
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, []);
  const Current = PAGES[page][1];
  return (
    <div className="flex h-full">
      <nav
        aria-label={t.app.name}
        className="relative flex w-14 shrink-0 flex-col gap-0.5 overflow-y-auto border-r bg-surface p-2 xl:w-48"
      >
        <div className="grid shrink-0 justify-items-center pt-1.5 pb-3 xl:justify-items-start xl:px-2">
          <Logo className="h-6 xl:hidden" />
          <Logo name className="hidden h-6 xl:block" />
        </div>
        {(Object.keys(PAGES) as Page[]).map((p) => {
          const Icon = PAGES[p][0];
          return (
            <Fragment key={p}>
              {GROUPS[p] && (
                <div className="mx-1 my-1.5 border-t pt-0 text-muted-foreground text-xs xl:mx-0 xl:my-0 xl:border-0 xl:px-2 xl:pt-3 xl:pb-1">
                  <span className="sr-only xl:not-sr-only">{t.nav[GROUPS[p]]}</span>
                </div>
              )}
              <button
                type="button"
                data-testid={`nav-${p}`}
                aria-current={page === p ? 'page' : undefined}
                title={t.nav[p]}
                onClick={() => page !== p && useStore.getState().go(p)}
                className={cn(
                  'relative flex h-8 shrink-0 items-center justify-center gap-2.5 rounded-md px-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring xl:h-auto xl:min-h-8 xl:justify-start xl:py-1',
                  page === p ? 'bg-primary/12 font-medium text-primary' : 'hover:bg-muted',
                  p === 'settings' && 'mt-auto',
                )}
              >
                <Icon className="size-4 shrink-0" />
                <span className="sr-only xl:not-sr-only xl:min-w-0 xl:flex-1">{t.nav[p]}</span>
                {p === 'monitor' && errors > 0 && (
                  <span
                    className="absolute top-0 right-0 rounded bg-surface px-1 text-[11px] text-bad tabular-nums leading-tight xl:static xl:bg-bad/12 xl:px-1.5 xl:text-xs xl:leading-normal"
                    title={`${t.monitor.errors} (${t.monitor.last10})`}
                    data-testid="recent-errors"
                  >
                    {errors > 999 ? '999+' : errors}
                  </span>
                )}
                {(busy[p] ?? 0) > 0 && (
                  <span
                    className="absolute top-0 right-0 rounded bg-surface px-1 text-[11px] text-busy tabular-nums leading-tight xl:static xl:bg-busy/12 xl:px-1.5 xl:text-xs xl:leading-normal"
                    title={t.designer.running}
                    data-testid={`busy-${p}`}
                  >
                    {busy[p]}
                  </span>
                )}
              </button>
            </Fragment>
          );
        })}
      </nav>
      <main className="flex min-w-0 flex-1 flex-col">
        {host.state !== 'ready' && (
          <p role="alert" className="bg-bad/12 px-4 py-2 text-bad text-sm">
            {host.state === 'failed' ? t.host.failed : t.host.restarting}
          </p>
        )}
        <div className="min-h-0 flex-1">
          <ErrorBoundary key={page} title={t.common.refresh}>
            <Current />
          </ErrorBoundary>
        </div>
      </main>
      <Confirm
        open={pending !== null}
        onClose={() => useStore.setState({ pending: null })}
        title={t.common.unsaved}
        text={t.common.discard}
        action={t.common.discardYes}
        onConfirm={() => {
          useStore.setState({ pending: null, guard: null });
          pending?.();
        }}
      />
      <Toasts />
    </div>
  );
}

function Toasts() {
  const { t } = useLocale();
  const toasts = useStore((s) => s.toasts);
  return (
    <div aria-live="polite" className="fixed right-4 bottom-4 z-50 grid w-[min(20rem,calc(100vw-2rem))] gap-2">
      {toasts.map((x) => (
        <div
          key={x.id}
          role={x.kind === 'bad' ? 'alert' : 'status'}
          className={cn(
            'flex items-start gap-2 rounded-md border bg-surface px-3 py-2 text-sm shadow-lg',
            x.kind === 'bad' ? 'border-bad/60 text-bad' : 'border-ok/60',
          )}
        >
          <span className="min-w-0 flex-1 break-words">{x.text}</span>
          <button type="button" aria-label={t.common.close} onClick={() => dismiss(x.id)}>
            <X className="size-4 opacity-60" />
          </button>
        </div>
      ))}
    </div>
  );
}

/** One broken page must not take the navigation with it. */
class ErrorBoundary extends Component<{ children: ReactNode; title: string }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" className="grid h-full place-content-center gap-3 p-8 text-center">
        <p className="font-mono text-bad text-sm">{this.state.error.message}</p>
        <button
          type="button"
          className="justify-self-center rounded-md border px-3 py-1"
          onClick={() => this.setState({ error: null })}
        >
          {this.props.title}
        </button>
      </div>
    );
  }
}
