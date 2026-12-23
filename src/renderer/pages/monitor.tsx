import { ArrowRight } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Charts, Figures } from '@/components/chart.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Badge, PageBody, Section, TabPanel, Tabs } from '@/components/ui/misc.tsx';
import { Select } from '@/components/ui/select.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { useErrors, useHistory } from '@/lib/monitor.ts';
import { type OpenKind, type Page, show, useStore } from '@/lib/store.ts';
import { duration } from '@/lib/utils.ts';
import type { MonitorSnapshot, StreamStatus } from '../../shared/ipc.ts';
import { metricLabel, metricValue } from '../../shared/metric-names.ts';
import { StreamBadge } from './designer/stream-controls.tsx';
import { ErrorsView } from './errors.tsx';
import { TABLE, Tile } from './monitor-parts.tsx';

const openItem = (page: Page, kind: OpenKind, id: string) => useStore.getState().go(page, () => show(kind, id));

/** What is going on right now, and how it went over the last minutes or hours. */
export function MonitorPage() {
  const { t } = useLocale();
  const m = t.monitor;
  const now = useStore((s) => s.monitor);
  const tab = useStore((s) => s.monitorTab);
  const [minutes, setMinutes] = useState(10);
  if (!now) return null;
  return (
    <div className="flex h-full flex-col" data-testid="monitor">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4">
        <h2 className="font-semibold text-lg">{m.title}</h2>
        <Select
          aria-label={m.range}
          className="w-40"
          value={String(minutes)}
          onChange={(v) => setMinutes(Number(v))}
          options={[
            { value: '10', label: m.last10 },
            { value: '60', label: m.lastHour },
            { value: '1440', label: m.lastDay },
          ]}
        />
      </div>
      <Tabs
        value={tab}
        onChange={(v) => useStore.setState({ monitorTab: v as typeof tab })}
        className="flex-1"
        tabs={[
          { value: 'performance', label: m.performance },
          {
            value: 'errors',
            label: (
              <span className="flex items-center gap-1.5">
                {m.errors}
                {now.errors > 0 && <Badge tone="bad">{now.errors.toLocaleString()}</Badge>}
              </span>
            ),
          },
        ]}
      >
        <TabPanel value="performance" className="overflow-auto">
          <Performance now={now} minutes={minutes} />
        </TabPanel>
        <TabPanel value="errors" className="overflow-auto">
          <Errors minutes={minutes} />
        </TabPanel>
      </Tabs>
    </div>
  );
}

/** Asks only while it is on the screen. */
function Errors({ minutes }: { minutes: number }) {
  const data = useErrors(minutes);
  return <PageBody>{data && <ErrorsView data={data} />}</PageBody>;
}

function Performance({ now, minutes }: { now: MonitorSnapshot; minutes: number }) {
  const { t, lang } = useLocale();
  const m = t.monitor;
  const points = useHistory('app', minutes);
  const { workflows: w, scenarios } = now;
  const idle = w.active + scenarios.active + now.streams.length + now.lines.length + now.loads.length === 0;
  return (
    <PageBody>
      <div data-full-rows className="grid grid-cols-5 gap-2 @3xl:gap-3">
        <Tile
          label={m.workflows}
          value={w.active}
          note={`${m.waiting} ${w.waiting.toLocaleString()} · ${metricValue('perSecond', w.perSecond)}`}
        />
        <Tile
          label={m.streams}
          value={now.streams.length}
          note={metricValue(
            'perSecond',
            now.streams.reduce((n, s) => n + s.perSecond, 0),
          )}
        />
        <Tile label={m.scenarios} value={scenarios.active} note={`${m.waiting} ${scenarios.waiting}`} />
        <Tile
          label={m.lines}
          value={now.lines.length}
          note={`${metricLabel('inside', lang)} ${now.lines.reduce((n, l) => n + l.inside, 0).toLocaleString()}`}
        />
        <Tile
          label={m.loads}
          value={now.loads.length}
          note={metricValue(
            'perSecond',
            now.loads.reduce((n, l) => n + l.perSecond, 0),
          )}
        />
      </div>
      {idle && <p className="text-muted-foreground text-sm">{m.idle}</p>}
      <Section panel title={m.curves}>
        <Charts
          points={points}
          metrics={['eventsPerSecond', 'workflowsPerSecond', 'workflows', 'workflowsWaiting', 'cpu', 'memoryMb']}
        />
      </Section>
      {now.streams.map((s) => (
        <Stream key={s.pipelineId} stream={s} minutes={minutes} />
      ))}
      {now.lines.length > 0 && <LinesTable lines={now.lines} />}
      {now.loads.map((l) => (
        <Part
          key={l.loadTestId}
          title={l.name}
          kind={m.loads}
          onOpen={() => openItem('loads', 'loadTests', l.loadTestId)}
        >
          <FigureRow
            values={{
              perSecond: l.perSecond,
              p95: l.recentP95,
              p99: l.recentP99,
              sent: l.figures.sent,
              failed: l.figures.failed,
              inFlight: l.figures.inFlight,
            }}
          />
        </Part>
      ))}
      <Processes now={now} />
    </PageBody>
  );
}

function Part({
  title,
  kind,
  badge,
  onOpen,
  children,
}: {
  title: string;
  kind: string;
  badge?: ReactNode;
  onOpen: () => void;
  children: ReactNode;
}) {
  const { t } = useLocale();
  return (
    <Section
      panel
      title={
        <span className="flex flex-wrap items-center gap-x-2">
          {title} <span className="font-normal text-muted-foreground text-xs">{kind}</span> {badge}
        </span>
      }
      action={
        <Button size="sm" variant="ghost" onClick={onOpen}>
          {t.monitor.open}
          <ArrowRight />
        </Button>
      }
    >
      {children}
    </Section>
  );
}
function FigureRow({ values }: { values: Record<string, number> }) {
  const { lang } = useLocale();
  const BAD = ['dead', 'failed', 'dropped', 'lost'];
  return (
    <Figures
      items={Object.entries(values).map(([k, v]) => [
        metricLabel(k, lang),
        metricValue(k, v),
        BAD.includes(k) && v > 0 ? 'bad' : undefined,
      ])}
    />
  );
}

function Stream({ stream: s, minutes }: { stream: StreamStatus; minutes: number }) {
  const { t } = useLocale();
  const points = useHistory(`pipeline:${s.pipelineId}`, minutes);
  return (
    <Part
      title={s.name}
      kind={t.monitor.streams}
      badge={<StreamBadge state={s.state} />}
      onOpen={() => openItem('pipeline', 'pipelines', s.pipelineId)}
    >
      {s.reason && <p className="text-sm text-warn">{s.reason}</p>}
      <FigureRow
        values={{
          delivered: s.counters.delivered,
          duplicates: s.counters.duplicates,
          retries: s.counters.retries,
          dead: s.counters.dead,
          dropped: s.counters.dropped,
          reconnects: s.counters.reconnects,
          restarts: s.restarts,
          busy: s.busy,
          heapMb: s.heapMb,
        }}
      />
      <Charts points={points} metrics={['perSecond', 'lag', 'queue', 'p95', 'p99']} />
    </Part>
  );
}

function LinesTable({ lines }: { lines: MonitorSnapshot['lines'] }) {
  const { t, lang } = useLocale();
  return (
    <Section panel title={t.monitor.lines}>
      <div className="overflow-x-auto">
        <table className={TABLE}>
          <thead>
            <tr>
              <th>{t.common.name}</th>
              {['finished', 'inside', 'rejected', 'avgLeadMs', 'sent', 'failed', 'down'].map((k) => (
                <th key={k}>{metricLabel(k, lang)}</th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.lineId}>
                <td className="font-medium">{l.name}</td>
                <td>
                  {l.finished.toLocaleString()}
                  {l.items > 0 && ` / ${l.items.toLocaleString()}`}
                </td>
                <td>{l.inside.toLocaleString()}</td>
                <td>{l.rejected.toLocaleString()}</td>
                <td>{duration(l.avgLeadMs)}</td>
                <td>{l.sent.toLocaleString()}</td>
                <td className={l.failed > 0 ? 'text-bad' : ''}>{l.failed.toLocaleString()}</td>
                <td>{l.stations.filter((s) => s.state === 'down').length}</td>
                <td className="text-right">
                  <Button size="sm" variant="ghost" onClick={() => openItem('lines', 'lines', l.lineId)}>
                    {t.monitor.open}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

function Processes({ now }: { now: MonitorSnapshot }) {
  const { t, lang } = useLocale();
  return (
    <Section
      panel
      title={t.monitor.resources}
      action={<Badge>{`${metricLabel('busy', lang)} ${metricValue('busy', now.engine.busy)}`}</Badge>}
    >
      <table className={TABLE} data-testid="processes">
        <thead>
          <tr>
            <th className="w-1/2">{t.common.name}</th>
            <th>{metricLabel('cpu', lang)}</th>
            <th>{metricLabel('memoryMb', lang)}</th>
          </tr>
        </thead>
        <tbody>
          {now.processes.map((p) => (
            <tr key={p.name}>
              <td>{t.monitor.process[p.name] ?? p.name}</td>
              <td>{metricValue('cpu', p.cpu)}</td>
              <td>{metricValue('memoryMb', p.memoryMb)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}
