import { Boxes, Cable, Settings as Gear, History, Layers, Workflow, X } from 'lucide-react';
import { Component, type ReactNode, useEffect } from 'react';
import { Confirm } from '@/components/confirm.tsx';
import { LocaleProvider, useLocale } from '@/i18n/index.tsx';
import { useSettings } from '@/lib/queries.ts';
import { dismiss, type Page, useStore } from '@/lib/store.ts';
import { cn } from '@/lib/utils.ts';
import { DesignerPage } from '@/pages/designer/index.tsx';
import { EnvironmentsPage } from '@/pages/environments.tsx';
import { InterfacesPage } from '@/pages/interfaces.tsx';
import { RunsPage } from '@/pages/runs/index.tsx';
import { SettingsPage } from '@/pages/settings.tsx';
import { SystemsPage } from '@/pages/systems.tsx';

const PAGES: Record<Page, [typeof Boxes, () => ReactNode]> = {
  designer: [Workflow, DesignerPage],
  systems: [Boxes, SystemsPage],
  interfaces: [Cable, InterfacesPage],
  environments: [Layers, EnvironmentsPage],
  runs: [History, RunsPage],
  settings: [Gear, SettingsPage],
};

export function App() {
  const settings = useSettings();
  const theme = settings?.theme ?? 'system';
  const lang = settings?.language ?? 'ko';
  useEffect(() => {
    const dark = matchMedia('(prefers-color-scheme: dark)');
    const apply = () =>
      document.documentElement.classList.toggle('dark', theme === 'dark' || (theme === 'system' && dark.matches));
    apply();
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
  const running = useStore((s) => s.run?.status === 'running');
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
      <nav aria-label={t.app.name} className="flex w-44 shrink-0 flex-col gap-0.5 border-r bg-surface p-2">
        <div className="px-2 pt-1.5 pb-3 font-semibold text-sm leading-tight">{t.app.name}</div>
        {(Object.keys(PAGES) as Page[]).map((p) => {
          const Icon = PAGES[p][0];
          return (
            <button
              key={p}
              type="button"
              data-testid={`nav-${p}`}
              aria-current={page === p ? 'page' : undefined}
              onClick={() => page !== p && useStore.getState().go(p)}
              className={cn(
                'flex items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring',
                page === p ? 'bg-primary/12 font-medium text-primary' : 'hover:bg-muted',
                p === 'settings' && 'mt-auto',
              )}
            >
              <Icon className="size-4" />
              <span className="flex-1">{t.nav[p]}</span>
              {p === 'runs' && running && (
                <span className="size-2 animate-pulse rounded-full bg-busy" title={t.designer.running} />
              )}
            </button>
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
    <div aria-live="polite" className="fixed right-4 bottom-4 z-50 grid w-80 gap-2">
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
