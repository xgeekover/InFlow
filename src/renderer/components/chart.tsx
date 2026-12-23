import { useRef, useState } from 'react';
import { useLocale } from '@/i18n/index.tsx';
import { cn } from '@/lib/utils.ts';
import type { MetricPoint } from '../../shared/ipc.ts';
import { metricLabel, metricValue } from '../../shared/metric-names.ts';

const W = 400;
const H = 96;
const TOP = 8;
/** A line is cut where nothing was recorded for this long. */
const GAP_MS = 30_000;

/** A round number a little above the highest value, so the top line can carry a label. */
function ceiling(max: number): number {
  if (max <= 0) return 1;
  const unit = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 2.5, 5, 10].map((n) => n * unit).find((n) => n >= max)!;
}

/** One measure over time. Several measures are several charts, each with its own scale. */
export function LineChart({
  points,
  metric,
  className,
}: {
  points: MetricPoint[];
  metric: string;
  className?: string;
}) {
  const { lang, t } = useLocale();
  const box = useRef<SVGSVGElement>(null);
  const [at, setAt] = useState<number | null>(null);
  const label = metricLabel(metric, lang);
  const values = points.map((p) => p[metric] ?? 0);
  const top = ceiling(Math.max(0, ...values));
  const from = points[0]?.ts ?? 0;
  const span = Math.max(1, (points.at(-1)?.ts ?? 1) - from);
  const x = (i: number) => ((points[i]!.ts - from) / span) * W;
  const y = (i: number) => H - (values[i]! / top) * (H - TOP);
  const path = points
    .map((p, i) => `${i === 0 || p.ts - points[i - 1]!.ts > GAP_MS ? 'M' : 'L'}${x(i).toFixed(1)},${y(i).toFixed(1)}`)
    .join('');
  const pick = (clientX: number) => {
    const r = box.current!.getBoundingClientRect();
    const ts = from + ((clientX - r.x) / r.width) * span;
    let best = 0;
    for (let i = 1; i < points.length; i++)
      if (Math.abs(points[i]!.ts - ts) < Math.abs(points[best]!.ts - ts)) best = i;
    setAt(best);
  };
  const shown = at === null ? null : Math.min(at, points.length - 1);
  const time = (ts: number) => new Date(ts).toLocaleTimeString(lang, { hour12: false });
  return (
    <figure className={cn('grid gap-1', className)} data-testid={`chart-${metric}`}>
      <figcaption className="flex items-baseline justify-between gap-3">
        <span className="text-muted-foreground text-xs">{label}</span>
        <span className="font-medium text-sm tabular-nums">
          {points.length > 0 ? metricValue(metric, values[shown ?? values.length - 1]!) : ''}
          {shown !== null && (
            <span className="ml-2 font-normal text-muted-foreground text-xs">{time(points[shown]!.ts)}</span>
          )}
        </span>
      </figcaption>
      {points.length < 2 ? (
        <div className="grid h-(--chart-height) place-items-center rounded bg-muted/50 text-muted-foreground text-xs">
          {t.monitor.noCurve}
        </div>
      ) : (
        // Arrow keys move along the curve, for whoever has no mouse.
        <div
          role="slider"
          tabIndex={0}
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={points.length - 1}
          aria-valuenow={shown ?? points.length - 1}
          aria-valuetext={metricValue(metric, values[shown ?? values.length - 1]!)}
          onKeyDown={(e) => {
            const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
            if (by !== 0) setAt(Math.max(0, Math.min(points.length - 1, (shown ?? points.length - 1) + by)));
          }}
          onBlur={() => setAt(null)}
          className="relative rounded outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <svg
            ref={box}
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            aria-hidden="true"
            className="h-(--chart-height) w-full overflow-visible"
            onPointerMove={(e) => pick(e.clientX)}
            onPointerLeave={() => setAt(null)}
          >
            {[TOP, (H + TOP) / 2, H].map((line) => (
              <line
                key={line}
                x1={0}
                x2={W}
                y1={line}
                y2={line}
                stroke="var(--border)"
                vectorEffect="non-scaling-stroke"
              />
            ))}
            <path d={path} fill="none" stroke="var(--primary)" strokeWidth={2} vectorEffect="non-scaling-stroke" />
            {shown !== null && (
              <line
                x1={x(shown)}
                x2={x(shown)}
                y1={TOP}
                y2={H}
                stroke="var(--muted-foreground)"
                vectorEffect="non-scaling-stroke"
              />
            )}
          </svg>
          {shown !== null && (
            <span
              className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary ring-2 ring-surface"
              style={{ left: `${(x(shown) / W) * 100}%`, top: `${(y(shown) / H) * 100}%` }}
            />
          )}
          <span className="absolute top-2 left-0 bg-background/70 pr-1 text-[11px] text-muted-foreground tabular-nums leading-none">
            {metricValue(metric, top)}
          </span>
        </div>
      )}
    </figure>
  );
}

/** How many charts stand side by side, so that the rows are full at every width. */
const ROWS: Record<number, string> = {
  3: '@2xl:grid-cols-3',
  4: '@xl:grid-cols-2 @6xl:grid-cols-4',
  // Three and two, until all five fit.
  5: '@2xl:grid-cols-6 @2xl:@max-7xl:[&>*]:col-span-2 @2xl:@max-7xl:[&>:nth-child(n+4)]:col-span-3 @7xl:grid-cols-5',
  6: '@xl:grid-cols-2 @4xl:grid-cols-3 @[110rem]:grid-cols-6',
};
/** The same span of time for several measures. */
export function Charts({ points, metrics, testId }: { points: MetricPoint[]; metrics: string[]; testId?: string }) {
  return (
    <div className="@container" data-testid={testId}>
      <div data-full-rows className={cn('grid grid-cols-[minmax(0,1fr)] gap-x-8 gap-y-5', ROWS[metrics.length])}>
        {metrics.map((k) => (
          <LineChart key={k} points={points} metric={k} />
        ))}
      </div>
    </div>
  );
}

/** Small numbers side by side: what it is, and how much. */
export function Figures({
  items,
  className,
}: {
  items: [label: string, value: string, tone?: 'bad' | 'warn'][];
  className?: string;
}) {
  return (
    <dl className={cn('grid grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] gap-x-4 gap-y-3', className)}>
      {items.map(([k, v, tone]) => (
        <div key={k}>
          <dt className="text-muted-foreground text-xs">{k}</dt>
          <dd
            className={cn(
              'font-medium text-base tabular-nums',
              tone === 'bad' && 'text-bad',
              tone === 'warn' && 'text-warn',
            )}
          >
            {v}
          </dd>
        </div>
      ))}
    </dl>
  );
}
