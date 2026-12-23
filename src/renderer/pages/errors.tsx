import { ArrowRight, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Badge, Section } from '@/components/ui/misc.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { openRun, type Page, show, useStore } from '@/lib/store.ts';
import { clock, cn } from '@/lib/utils.ts';
import type { ErrorGroup, ErrorOverview, ErrorSubject } from '../../shared/ipc.ts';
import type { RunKind } from '../../shared/model.ts';
import { TABLE, Tile } from './monitor-parts.tsx';

const PLACES = {
  pipeline: ['pipeline', 'pipelines'],
  line: ['lines', 'lines'],
  load: ['loads', 'loadTests'],
  workflow: ['workflow', 'workflows'],
  scenario: ['designer', 'scenarios'],
} as const satisfies Record<RunKind, [Page, string]>;
/** Where an error can be looked at: its run, with the steps that failed, or else the thing itself. */
function openError({ kind, id, runId, where }: ErrorGroup) {
  // Only scenarios and workflows keep the results of their steps.
  if (runId) return openRun(runId, where && (kind === 'scenario' || kind === 'workflow') ? 'failed' : null);
  const [page, open] = PLACES[kind];
  useStore.getState().go(page, () => show(open, id));
}

const keyOf = (x: { kind: RunKind; id: string }) => `${x.kind}:${x.id}`;
function useWhen() {
  const { lang } = useLocale();
  return (ts: number) => {
    const d = new Date(ts);
    const time = clock(ts).slice(0, 8);
    return d.toDateString() === new Date().toDateString()
      ? time
      : `${d.toLocaleDateString(lang, { month: 'numeric', day: 'numeric' })} ${time}`;
  };
}

/** What goes wrong in everything that runs, side by side. */
export function ErrorsView({ data }: { data: ErrorOverview }) {
  const { t } = useLocale();
  const m = t.monitor;
  const [picked, setPicked] = useState<string | null>(null);
  const { subjects } = data;
  const total = (of: 'running' | 'waiting' | 'passed' | 'failed' | 'errors' | 'handled') =>
    subjects.reduce((n, s) => n + s[of], 0);
  const one = subjects.find((s) => keyOf(s) === picked) ?? null;
  const groups = one ? data.groups.filter((g) => keyOf(g) === picked) : data.groups;
  const different = one ? one.groups : data.groupCount;
  const series = one ? one.series : data.subjects.reduce(addUp, new Array<number>(60).fill(0));
  const affected = subjects.filter((s) => s.errors > 0).length;
  return (
    <>
      <div data-full-rows className="grid grid-cols-2 gap-2 @2xl:grid-cols-4 @3xl:gap-3">
        <Tile label={m.active} value={total('running')} note={`${m.waiting} ${total('waiting').toLocaleString()}`} />
        <Tile
          label={m.affected}
          value={affected}
          note={m.ofAll(subjects.length)}
          tone={affected > 0 ? 'bad' : undefined}
        />
        <Tile
          label={m.errorCount}
          value={total('errors')}
          note={`${m.handled} ${total('handled').toLocaleString()}`}
          tone={total('errors') > 0 ? 'bad' : undefined}
        />
        <Tile
          label={m.failedRuns}
          value={total('failed')}
          note={`${m.passed} ${total('passed').toLocaleString()}`}
          tone={total('failed') > 0 ? 'bad' : undefined}
        />
      </div>
      <Section
        panel
        title={one ? `${m.errorsOverTime}: ${one.name}` : m.errorsOverTime}
        action={
          one && (
            <Button size="sm" variant="ghost" onClick={() => setPicked(null)}>
              <X />
              {m.showAll}
            </Button>
          )
        }
      >
        <ErrorBars series={series} from={data.from} width={data.width} />
      </Section>
      <Section panel title={m.bySubject}>
        {subjects.length === 0 ? (
          <p className="text-muted-foreground text-sm">{m.nothingRan}</p>
        ) : (
          <Subjects items={subjects} picked={picked} onPick={(k) => setPicked(k === picked ? null : k)} />
        )}
      </Section>
      <Section panel title={one ? `${m.errorList}: ${one.name}` : m.errorList}>
        {groups.length === 0 ? (
          <p className="text-muted-foreground text-sm" data-testid="no-errors">
            {m.noErrors}
          </p>
        ) : (
          <Groups items={groups} />
        )}
        {different > groups.length && (
          <p className="text-muted-foreground text-xs">{m.onlyLatest(groups.length, different)}</p>
        )}
      </Section>
    </>
  );
}
const addUp = (sum: number[], s: ErrorSubject) => sum.map((n, i) => n + (s.series[i] ?? 0));

/** How many errors there were in each part of the period. */
function ErrorBars({ series, from, width }: { series: number[]; from: number; width: number }) {
  const { t } = useLocale();
  const when = useWhen();
  const box = useRef<SVGSVGElement>(null);
  const [at, setAt] = useState<number | null>(null);
  const top = Math.max(1, ...series);
  const total = series.reduce((n, x) => n + x, 0);
  const pick = (clientX: number) => {
    const r = box.current!.getBoundingClientRect();
    setAt(Math.min(series.length - 1, Math.max(0, Math.floor(((clientX - r.x) / r.width) * series.length))));
  };
  return (
    <figure className="grid gap-1" data-testid="error-bars">
      <figcaption className="flex items-baseline justify-between gap-3 text-xs">
        <span className="text-muted-foreground">{t.monitor.perBar(width / 1000)}</span>
        <span className="font-medium text-sm tabular-nums">
          {(at === null ? total : series[at]!).toLocaleString()}
          {at !== null && (
            <span className="ml-2 font-normal text-muted-foreground text-xs">{when(from + at * width)}</span>
          )}
        </span>
      </figcaption>
      <svg
        ref={box}
        viewBox={`0 0 ${series.length * 10} 100`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${t.monitor.errorsOverTime}: ${total.toLocaleString()}`}
        className="h-(--chart-height) w-full border-b"
        onPointerMove={(e) => pick(e.clientX)}
        onPointerLeave={() => setAt(null)}
      >
        {at !== null && <rect x={at * 10} y={0} width={10} height={100} fill="var(--muted)" />}
        {series.map((n, i) => {
          // One error among thousands still shows.
          const height = n === 0 ? 0 : Math.max(3, (n / top) * 96);
          return (
            <rect key={from + i * width} x={i * 10 + 1} y={100 - height} width={8} height={height} fill="var(--bad)" />
          );
        })}
      </svg>
      <div className="flex justify-between text-[11px] text-muted-foreground tabular-nums">
        <span>{when(from)}</span>
        <span>{when(from + series.length * width)}</span>
      </div>
    </figure>
  );
}
/** The same, small enough for a row, so that things that failed together stand out. */
function Strip({ series }: { series: number[] }) {
  const top = Math.max(1, ...series);
  return (
    <svg
      viewBox={`0 0 ${series.length} 20`}
      preserveAspectRatio="none"
      aria-hidden="true"
      className="h-5 w-32 border-b"
    >
      {series.map((n, i) => {
        const height = n === 0 ? 0 : Math.max(3, (n / top) * 20);
        return <rect key={i} x={i} y={20 - height} width={0.8} height={height} fill="var(--bad)" />;
      })}
    </svg>
  );
}

function Subjects({
  items,
  picked,
  onPick,
}: {
  items: ErrorSubject[];
  picked: string | null;
  onPick: (key: string) => void;
}) {
  const { t } = useLocale();
  const m = t.monitor;
  const when = useWhen();
  return (
    <div className="overflow-x-auto">
      <table className={TABLE} data-testid="error-subjects">
        <thead>
          <tr>
            <th>{t.common.name}</th>
            <th>{m.now}</th>
            <th>{m.passed}</th>
            <th>{m.failed}</th>
            <th>{m.errors}</th>
            <th>{m.errorsOverTime}</th>
            <th className="w-full">{m.lastError}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((s) => (
            <tr key={keyOf(s)} className={cn(picked === keyOf(s) && 'bg-muted')}>
              <td>
                <button
                  type="button"
                  aria-pressed={picked === keyOf(s)}
                  title={m.onlyThis}
                  onClick={() => onPick(keyOf(s))}
                  className="grid rounded text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="font-medium">{s.name}</span>
                  <span className="text-muted-foreground text-xs">{t.runs.kinds[s.kind]}</span>
                </button>
              </td>
              <td>
                {s.running > 0 ? (
                  <Badge tone="busy">
                    {m.active} {s.running > 1 && s.running.toLocaleString()}
                  </Badge>
                ) : s.waiting > 0 ? (
                  <Badge tone="warn">
                    {m.waiting} {s.waiting > 1 && s.waiting.toLocaleString()}
                  </Badge>
                ) : (
                  <Badge>{m.over}</Badge>
                )}
              </td>
              <td>{s.passed.toLocaleString()}</td>
              <td className={cn(s.failed > 0 && 'text-bad')}>{s.failed.toLocaleString()}</td>
              <td className={cn('font-medium', s.errors > 0 && 'text-bad')}>{s.errors.toLocaleString()}</td>
              <td>
                <Strip series={s.series} />
              </td>
              <td>
                {s.errors > 0 && (
                  <div className="grid max-w-[28rem] min-w-48">
                    <span className="truncate font-mono text-xs" title={s.lastText}>
                      {s.lastText || m.otherErrors}
                    </span>
                    <span className="text-muted-foreground text-xs">{when(s.lastTs)}</span>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Groups({ items }: { items: ErrorGroup[] }) {
  const { t } = useLocale();
  const m = t.monitor;
  const when = useWhen();
  return (
    <ul className="grid divide-y" data-testid="error-groups">
      {items.map((g) => (
        <li key={g.key} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
          <Badge tone={g.handled === g.count ? 'warn' : 'bad'} className="mt-0.5 min-w-10 justify-center tabular-nums">
            {g.count.toLocaleString()}
          </Badge>
          <div className="grid min-w-0 flex-1 gap-0.5">
            <p className="line-clamp-3 break-words font-mono text-xs">{g.text || m.otherErrors}</p>
            <p className="text-muted-foreground text-xs">
              {[
                g.name,
                t.runs.kinds[g.kind],
                g.where,
                g.count > 1 ? `${when(g.firstTs)} ~ ${when(g.lastTs)}` : when(g.lastTs),
                g.handled > 0 && (g.handled === g.count ? m.handledAll : `${m.handled} ${g.handled.toLocaleString()}`),
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
          <Button size="sm" variant="ghost" onClick={() => openError(g)}>
            {m.open}
            <ArrowRight />
          </Button>
        </li>
      ))}
    </ul>
  );
}
