import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, FileSpreadsheet, FileText, RotateCcw, Sparkles, Trash2, Waypoints } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { Charts, Figures } from '@/components/chart.tsx';
import { Confirm } from '@/components/confirm.tsx';
import { JsonView } from '@/components/json-view.tsx';
import { DetailHeader, ListItem, MasterDetail } from '@/components/master-detail.tsx';
import { MessageDetail, MessageList } from '@/components/message-list.tsx';
import { RunBadge } from '@/components/run-badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Badge, Columns, Empty, Field, PageBody, Section, TabPanel, Tabs, Toggle } from '@/components/ui/misc.tsx';
import { Select } from '@/components/ui/select.tsx';
import { useLocale } from '@/i18n/index.tsx';
import type { Locale } from '@/i18n/ko.ts';
import { call } from '@/lib/api.ts';
import { useDefinitions } from '@/lib/definitions.ts';
import { usePastHistory } from '@/lib/monitor.ts';
import { useErrorText, useSettings } from '@/lib/queries.ts';
import { toast, useStore } from '@/lib/store.ts';
import { cn, duration } from '@/lib/utils.ts';
import type { RunSnapshot, StepRow, TraceRow } from '../../../shared/ipc.ts';
import { metricLabel, metricValue } from '../../../shared/metric-names.ts';
import { type Definitions, RUN_KINDS, type RunKind, type RunRecord } from '../../../shared/model.ts';
import { toHops } from './flow.ts';

const PAGE = 100;
const nextPage = <T extends { total: number; items: unknown[] }>(last: T, pages: T[]) => {
  const have = pages.reduce((n, p) => n + p.items.length, 0);
  return have < last.total ? have : undefined;
};

/** `everywhere` follows one correlation ID through all runs instead of showing one run. */
export function RunsPage() {
  const { t, lang } = useLocale();
  const picked = useStore((s) => s.selectedRun);
  const [kind, setKind] = useState<RunKind | ''>('');
  const [everywhere, setEverywhere] = useState<string | null>(null);
  const runs = useInfiniteQuery({
    queryKey: ['runs', 'list', kind],
    queryFn: ({ pageParam }) => call('run.list', { limit: PAGE, offset: pageParam, ...(kind ? { kind } : {}) }),
    placeholderData: keepPreviousData,
    initialPageParam: 0,
    getNextPageParam: nextPage,
  });
  const items = runs.data?.pages.flatMap((p) => p.items) ?? [];
  const current = items.find((r) => r.id === picked) ?? (picked === null ? items[0] : undefined);
  return (
    <MasterDetail
      title={t.runs.title}
      actions={
        <Button
          size="icon"
          variant="ghost"
          aria-label={t.runs.acrossEngines}
          title={t.runs.acrossEngines}
          onClick={() => setEverywhere('')}
        >
          <Waypoints />
        </Button>
      }
      list={
        <>
          <Select
            aria-label={t.runs.kind}
            className="mb-2 w-full"
            value={kind}
            onChange={(v) => setKind(v as RunKind)}
            options={[
              { value: '', label: t.common.all },
              ...RUN_KINDS.map((k) => ({ value: k, label: t.runs.kinds[k] })),
            ]}
          />
          {items.length === 0 && <p className="p-3 text-muted-foreground text-sm">{t.runs.empty}</p>}
          {items.map((r) => (
            <ListItem
              key={r.id}
              active={everywhere === null && r.id === current?.id}
              onClick={() => {
                setEverywhere(null);
                useStore.setState({ selectedRun: r.id });
              }}
              data-testid="run-item"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate">{r.scenarioName}</div>
                <div className="truncate font-normal text-muted-foreground text-xs">
                  {t.runs.kinds[r.kind]} ·{' '}
                  {new Date(r.startedAt).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'medium' })}
                </div>
              </div>
              <RunBadge status={r.status} />
            </ListItem>
          ))}
          {runs.hasNextPage && (
            <Button variant="ghost" className="w-full" onClick={() => void runs.fetchNextPage()}>
              {t.common.more}
            </Button>
          )}
        </>
      }
    >
      {everywhere !== null ? (
        <Everywhere key={everywhere} start={everywhere} />
      ) : current || picked ? (
        <RunDetail key={current?.id ?? picked} runId={(current?.id ?? picked)!} onFollow={setEverywhere} />
      ) : (
        <Empty>{t.runs.choose}</Empty>
      )}
    </MasterDetail>
  );
}

function RunDetail({ runId, onFollow }: { runId: string; onFollow: (correlationId: string) => void }) {
  const { t, lang } = useLocale();
  const client = useQueryClient();
  const errorText = useErrorText();
  const settings = useSettings();
  const [failedFirst] = useState(() => useStore.getState().runView === 'failed');
  const [tab, setTab] = useState(failedFirst ? 'steps' : 'overview');
  // It is for this run and not for the next one that is looked at.
  useEffect(() => useStore.setState({ runView: null }), []);
  const [removing, setRemoving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const { data, error } = useQuery({ queryKey: ['runs', 'one', runId], queryFn: () => call('run.get', { runId }) });
  const retry = useMutation({
    mutationFn: () => call('workflow.retry', { runId }),
    onError: (e) => toast('bad', errorText(e)),
    onSuccess: () => {
      toast('ok', t.runs.retryDone);
      return client.invalidateQueries({ queryKey: ['runs'] });
    },
  });
  const analyze = useMutation({
    mutationFn: () => call('ai.analyzeRun', { runId, language: lang }),
    onError: (e) => toast('bad', errorText(e)),
  });
  // Runs are kept for a limited time, and errors that lead here for longer.
  if (!data) return <Empty>{error ? errorText(error) : t.common.loading}</Empty>;
  const { run, snapshot } = data;
  const live = run.status === 'running' || run.status === 'queued';
  const hasSteps = run.kind === 'scenario' || run.kind === 'workflow';

  const save = async (format: 'html' | 'xlsx') => {
    setExporting(true);
    try {
      const { path } = await call('report.export', { runId, format, language: lang });
      if (path) toast('ok', `${t.runs.exported}: ${path}`);
    } catch (e) {
      toast('bad', errorText(e));
    } finally {
      setExporting(false);
    }
  };
  return (
    <div className="flex h-full flex-col">
      <DetailHeader
        title={
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate">{run.scenarioName}</span>
            <RunBadge status={run.status} />
          </span>
        }
      >
        {run.kind === 'workflow' && ['failed', 'aborted', 'cancelled'].includes(run.status) && (
          <Button disabled={retry.isPending} onClick={() => retry.mutate()}>
            <RotateCcw />
            {t.runs.retryRun}
          </Button>
        )}
        {settings?.ai.enabled && !live && (
          <Button disabled={analyze.isPending} onClick={() => analyze.mutate()}>
            <Sparkles />
            {analyze.isPending ? t.runs.analyzing : t.runs.analyze}
          </Button>
        )}
        <Button disabled={live || exporting} onClick={() => void save('html')}>
          <FileText />
          {t.runs.exportHtml}
        </Button>
        <Button disabled={live || exporting} onClick={() => void save('xlsx')}>
          <FileSpreadsheet />
          {t.runs.exportXlsx}
        </Button>
        <Button
          size="icon"
          variant="danger"
          aria-label={t.common.remove}
          disabled={live}
          onClick={() => setRemoving(true)}
        >
          <Trash2 />
        </Button>
      </DetailHeader>
      <Tabs
        value={tab}
        onChange={setTab}
        className="flex-1"
        tabs={[
          { value: 'overview', label: t.runs.overview },
          ...(hasSteps ? [{ value: 'steps', label: t.runs.stepsTab }] : []),
          { value: 'flow', label: t.runs.flowTab },
          { value: 'messages', label: t.runs.messagesTab },
        ]}
      >
        <TabPanel value="overview" className="overflow-auto">
          <Overview run={run} snapshot={snapshot} analysis={analyze.data?.text} />
        </TabPanel>
        <TabPanel value="steps" className="overflow-auto p-5">
          <Steps runId={runId} live={live} failedFirst={failedFirst} />
        </TabPanel>
        <TabPanel value="flow" className="overflow-hidden">
          <Flow runId={runId} snapshot={snapshot} live={live} onFollow={onFollow} />
        </TabPanel>
        <TabPanel value="messages" className="overflow-auto p-5">
          <Messages runId={runId} snapshot={snapshot} live={live} />
        </TabPanel>
      </Tabs>
      <Confirm
        open={removing}
        onClose={() => setRemoving(false)}
        title={run.scenarioName}
        text={t.common.confirmRemove}
        action={t.common.remove}
        onConfirm={() =>
          void call('run.remove', { runId })
            .then(() => {
              useStore.setState({ selectedRun: null });
              return client.invalidateQueries({ queryKey: ['runs'] });
            })
            .catch((e) => toast('bad', errorText(e)))
            .finally(() => setRemoving(false))
        }
      />
    </div>
  );
}

function Overview({
  run,
  snapshot,
  analysis,
}: {
  run: RunRecord;
  snapshot: RunSnapshot;
  analysis: string | undefined;
}) {
  const { t, lang } = useLocale();
  const s = run.summary;
  const metrics = Object.entries(s?.metrics ?? {});
  const { data: children } = useQuery({
    queryKey: ['runs', 'children', run.id],
    queryFn: () => call('run.list', { origin: `run ${run.id}`, limit: 100 }),
  });
  const facts: [string, ReactNode][] = [
    [t.runs.kind, t.runs.kinds[run.kind]],
    [t.runs.startedBy, originText(run.origin, t.runs)],
    [
      t.environments.title,
      run.environmentName.toLowerCase() === run.mode
        ? t.mode[run.mode]
        : `${run.environmentName} (${t.mode[run.mode]})`,
    ],
    [t.runs.started, new Date(run.startedAt).toLocaleString(lang)],
    [t.runs.duration, run.finishedAt ? duration(run.finishedAt - run.startedAt) : '…'],
  ];
  return (
    <PageBody>
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-x-4 gap-y-3 rounded-lg border bg-surface p-4">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt className="text-muted-foreground text-xs">{k}</dt>
            <dd className="font-medium">{v}</dd>
          </div>
        ))}
      </dl>
      {s?.firstError && (
        <div className="rounded-md border border-bad/50 bg-bad/8 p-3" data-testid="first-error">
          <div className="font-medium text-bad text-sm">{t.runs.firstError}</div>
          <p className="mt-1 break-words font-mono text-xs">{s.firstError}</p>
        </div>
      )}
      {analysis && (
        <Section panel title={t.runs.analysis}>
          <p className="text-muted-foreground text-xs">{t.runs.analysisNote}</p>
          <div className="whitespace-pre-wrap text-sm">{analysis}</div>
        </Section>
      )}
      {metrics.length > 0 && (
        <Section panel title={t.runs.figures}>
          <div data-testid="figures">
            <Figures
              items={metrics.map(([k, v]) => [
                metricLabel(k, lang),
                metricValue(k, v),
                v > 0 && ['dead', 'failed', 'lost', 'dropped'].includes(k) ? 'bad' : undefined,
              ])}
            />
          </div>
        </Section>
      )}
      <Curves run={run} />
      {s?.output !== undefined && s.output !== null && s.output !== '' && (
        <Section panel title={t.runs.output}>
          <JsonView value={s.output} />
        </Section>
      )}
      {children && children.items.length > 0 && (
        <Section panel title={t.runs.children}>
          <div className="grid gap-0.5" data-testid="children">
            {children.items.map((c) => (
              <ListItem key={c.id} active={false} onClick={() => useStore.setState({ selectedRun: c.id })}>
                <span className="w-28 shrink-0 text-muted-foreground text-xs">{t.runs.kinds[c.kind]}</span>
                <span className="min-w-0 flex-1 truncate">{c.scenarioName}</span>
                <RunBadge status={c.status} />
              </ListItem>
            ))}
          </div>
        </Section>
      )}
      <Columns className={s && s.steps.total > 0 ? undefined : '@4xl:grid-cols-[minmax(0,1fr)]'}>
        {s && s.steps.total > 0 && (
          <Section panel title={t.runs.results}>
            <table className="w-full text-sm tabular-nums [&_tr:last-child]:border-b-0 [&_td]:py-1.5 [&_td]:pr-3 [&_th]:pr-3 [&_th]:text-left [&_th]:font-medium [&_th]:text-muted-foreground [&_tr]:border-b">
              <tbody>
                <tr>
                  <th>{t.runs.steps}</th>
                  <td>
                    {t.runs.status.passed} {s.steps.passed.toLocaleString()}
                  </td>
                  <td className={cn(s.steps.failed > 0 && 'text-bad')}>
                    {t.runs.status.failed} {s.steps.failed.toLocaleString()}
                  </td>
                  <td>
                    {t.runs.status.skipped} {s.steps.skipped.toLocaleString()}
                  </td>
                </tr>
                <tr>
                  <th>{t.runs.assertions}</th>
                  <td>
                    {t.runs.status.passed} {(s.assertions.total - s.assertions.failed).toLocaleString()}
                  </td>
                  <td className={cn(s.assertions.failed > 0 && 'text-bad')}>
                    {t.runs.status.failed} {s.assertions.failed.toLocaleString()}
                  </td>
                  <td />
                </tr>
                <tr>
                  <th>{t.runs.messages}</th>
                  <td colSpan={3}>{s.messages.toLocaleString()}</td>
                </tr>
                {s.latency.count > 0 && (
                  <tr>
                    <th>{t.runs.latency}</th>
                    <td>
                      {t.runs.avg} {duration(s.latency.avg)}
                    </td>
                    <td>
                      {t.runs.p95} {duration(s.latency.p95)}
                    </td>
                    <td>
                      {t.interfaces.max} {duration(s.latency.max)}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </Section>
        )}
        <Section panel title={t.environments.bindings}>
          <div className="flex flex-wrap gap-2">
            {snapshot.defs.systems.map((x) => {
              const real =
                snapshot.environment.mode === 'real' ||
                (snapshot.environment.mode === 'hybrid' && snapshot.environment.bindings[x.id] === 'real');
              return (
                <Badge key={x.id} tone={real ? 'primary' : 'plain'}>
                  {x.name} · {real ? t.mode.useReal : t.mode.useVirtual}
                </Badge>
              );
            })}
          </div>
        </Section>
      </Columns>
    </PageBody>
  );
}

const CURVES: Partial<Record<RunKind, string[]>> = {
  pipeline: ['perSecond', 'lag', 'queue', 'p95', 'p99'],
  load: ['perSecond', 'p95', 'p99', 'inFlight'],
  line: ['finished', 'inside', 'down'],
};
/** How a stream, a line or a load test went over its time. */
function Curves({ run }: { run: RunRecord }) {
  const { t } = useLocale();
  const subject = `${run.kind}:${run.kind === 'load' ? run.id : run.scenarioId}`;
  const names = CURVES[run.kind];
  const points = usePastHistory(names ? subject : '', run.startedAt, run.finishedAt);
  if (!names || points.length < 2) return null;
  return (
    <Section panel title={t.monitor.curves}>
      <Charts points={points} metrics={names} testId="curves" />
    </Section>
  );
}
function originText(origin: string, w: Locale['runs']): string {
  const [who] = origin.split(' ');
  return (
    { user: w.byUser, app: w.byApp, schedule: w.bySchedule, run: w.byRun, stream: w.byStream, load: w.byLoad }[
      who as 'user'
    ] ?? origin
  );
}

/** One correlation ID through workflows, streams, lines and tests alike. */
function Everywhere({ start }: { start: string }) {
  const { t } = useLocale();
  const defs = useDefinitions();
  const [id, setId] = useState(start);
  const { data } = useQuery({
    queryKey: ['runs', 'everywhere', id],
    queryFn: () => call('trace.query', { correlationId: id.trim(), limit: 1000 }),
    enabled: id.trim() !== '',
    placeholderData: keepPreviousData,
  });
  const found = id.trim() === '' ? [] : (data?.items ?? []);
  const runs = [...new Set(found.map((m) => m.runId))];
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 p-5" data-testid="everywhere">
      <Field label={t.runs.acrossEngines} hint={t.runs.acrossHelp}>
        {(field) => (
          <Input
            id={field}
            className="font-mono"
            placeholder="Correlation ID"
            maxLength={200}
            value={id}
            onChange={(e) => setId(e.target.value)}
          />
        )}
      </Field>
      {found.length > 0 ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">
              {t.runs.followed} {data!.total.toLocaleString()}
            </span>
            {runs.map((r) => (
              <RunChip key={r} runId={r} />
            ))}
          </div>
          <div className="overflow-x-auto">
            <Sequence messages={found} defs={defs} />
          </div>
        </>
      ) : (
        <p className="text-muted-foreground text-sm">{t.common.empty}</p>
      )}
    </div>
  );
}
function RunChip({ runId }: { runId: string }) {
  const { t } = useLocale();
  const { data } = useQuery({ queryKey: ['runs', 'one', runId], queryFn: () => call('run.get', { runId }) });
  if (!data) return null;
  return (
    <Badge tone="primary">
      {t.runs.kinds[data.run.kind]} · {data.run.scenarioName}
    </Badge>
  );
}

function Steps({ runId, live, failedFirst }: { runId: string; live: boolean; failedFirst: boolean }) {
  const { t } = useLocale();
  const [onlyFailed, setOnlyFailed] = useState(failedFirst);
  const [open, setOpen] = useState<number | null>(null);
  const q = useInfiniteQuery({
    queryKey: ['runs', 'steps', runId, onlyFailed],
    queryFn: ({ pageParam }) =>
      call('run.steps', {
        runId,
        limit: PAGE,
        offset: pageParam,
        ...(onlyFailed ? { status: 'failed' as const } : {}),
      }),
    initialPageParam: 0,
    getNextPageParam: nextPage,
    placeholderData: keepPreviousData,
    refetchInterval: live ? 1500 : false,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Toggle label={t.runs.onlyFailed} checked={onlyFailed} onChange={setOnlyFailed} />
        <span className="text-muted-foreground text-xs tabular-nums">
          {(q.data?.pages[0]?.total ?? 0).toLocaleString()}
        </span>
      </div>
      <div className="overflow-hidden rounded-md border bg-surface" data-testid="steps">
        {items.map((s) => (
          <StepLine
            key={s.seq}
            step={s}
            open={open === s.seq}
            onToggle={() => setOpen(open === s.seq ? null : s.seq)}
          />
        ))}
      </div>
      {q.hasNextPage && (
        <Button className="justify-self-center" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
          {t.common.more}
        </Button>
      )}
    </div>
  );
}

function StepLine({ step: s, open, onToggle }: { step: StepRow; open: boolean; onToggle: () => void }) {
  const { t } = useLocale();
  return (
    <div className="border-b last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm outline-none hover:bg-muted/60 focus-visible:bg-muted"
      >
        <ChevronRight
          className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')}
        />
        <RunBadge status={s.status} />
        <span className="min-w-0 max-w-[50%] truncate font-medium" title={s.label || t.node[s.kind]}>
          {s.label || t.node[s.kind]}
        </span>
        {s.iteration && <span className="shrink-0 font-mono text-muted-foreground text-xs">#{s.iteration}</span>}
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-xs',
            s.status === 'failed' ? 'text-bad' : 'text-muted-foreground',
          )}
        >
          {s.message}
        </span>
        <span className="shrink-0 font-mono text-xs tabular-nums">{duration(s.durationMs)}</span>
      </button>
      {open && (
        <div className="grid gap-3 border-t bg-background p-4">
          <div className="flex flex-wrap gap-x-5 text-muted-foreground text-xs">
            <span className="font-medium text-foreground">{s.label || t.node[s.kind]}</span>
            <span>
              {t.runs.attempts} {s.attempts}
            </span>
            {s.correlationId && <span className="font-mono">{s.correlationId}</span>}
          </div>
          {s.message && <p className={cn('text-sm', s.status === 'failed' && 'text-bad')}>{s.message}</p>}
          {s.assertions.length > 0 && (
            <table className="w-full text-xs [&_td]:py-1 [&_td]:pr-3 [&_td]:align-top [&_th]:pr-3 [&_th]:text-left [&_th]:font-medium [&_th]:text-muted-foreground">
              <thead>
                <tr>
                  <th className="w-16" />
                  <th>{t.runs.assertions}</th>
                  <th>{t.runs.expected}</th>
                  <th>{t.runs.actual}</th>
                </tr>
              </thead>
              <tbody>
                {s.assertions.map((a, i) => (
                  <tr key={i}>
                    <td>
                      <RunBadge status={a.passed ? 'passed' : 'failed'} />
                    </td>
                    <td>{a.name}</td>
                    <td className="break-all font-mono">{a.expected}</td>
                    <td className={cn('break-all font-mono', !a.passed && 'text-bad')}>{a.actual}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {s.data !== undefined && s.data !== null && <JsonView value={s.data} />}
        </div>
      )}
    </div>
  );
}

function Flow({
  runId,
  snapshot,
  live,
  onFollow,
}: {
  runId: string;
  snapshot: RunSnapshot;
  live: boolean;
  onFollow: (correlationId: string) => void;
}) {
  const { t } = useLocale();
  const { data: flows = [] } = useQuery({
    queryKey: ['runs', 'flows', runId],
    queryFn: () => call('trace.flows', { runId, limit: 500 }),
    refetchInterval: live ? 2000 : false,
  });
  const [picked, setPicked] = useState<string | null>(null);
  const id = picked ?? flows[0]?.correlationId ?? null;
  const { data } = useQuery({
    queryKey: ['runs', 'flow', runId, id],
    queryFn: () => call('trace.query', { runId, correlationId: id!, limit: 1000 }),
    enabled: id !== null,
    placeholderData: keepPreviousData,
  });
  return (
    <div className="grid h-full grid-cols-[clamp(12rem,18vw,20rem)_minmax(0,1fr)]">
      <div className="overflow-auto border-r p-2">
        <p className="px-2 pb-2 text-muted-foreground text-xs">{t.runs.flowHelp}</p>
        {flows.map((f) => (
          <ListItem
            key={f.correlationId}
            active={f.correlationId === id}
            onClick={() => setPicked(f.correlationId)}
            data-testid="flow-item"
          >
            <span className="min-w-0 flex-1 truncate font-mono text-xs">{f.correlationId}</span>
            {f.errors > 0 && <Badge tone="bad">{f.errors}</Badge>}
            <span className="font-mono text-muted-foreground text-xs tabular-nums">{duration(f.durationMs)}</span>
          </ListItem>
        ))}
      </div>
      <div className="min-w-0 overflow-auto p-5">
        {data && data.items.length > 0 ? (
          <>
            {id && (
              <Button size="sm" variant="ghost" className="mb-3" onClick={() => onFollow(id)}>
                <Waypoints />
                {t.runs.acrossEngines}
              </Button>
            )}
            <Sequence messages={data.items} defs={snapshot.defs} />
          </>
        ) : (
          <Empty>{t.common.empty}</Empty>
        )}
      </div>
    </div>
  );
}

/** The app on the left, one lane per system, time going down. */
function Sequence({ messages, defs }: { messages: TraceRow[]; defs: Pick<Definitions, 'systems' | 'channels'> }) {
  const { t } = useLocale();
  const [open, setOpen] = useState<number | null>(null);
  const hops = toHops(messages);
  const systems = [...new Set(hops.map((h) => h.systemId))];
  const nameOf = (id: string) => defs.systems.find((s) => s.id === id)?.name ?? '?';
  const channelOf = (id: string) => defs.channels.find((c) => c.id === id)?.name ?? '';
  const lanes = systems.length + 1;
  const center = (lane: number) => ((lane + 0.5) / lanes) * 100;
  const t0 = hops[0]!.ts;
  const shown = hops.find((h) => h.seq === open);
  return (
    <div className="grid gap-4" data-testid="sequence">
      {/* With many systems it is wider than the window, and then it alone scrolls. */}
      <div className="overflow-x-auto">
        <div style={{ minWidth: lanes * 120 + 80 }}>
          <div
            className="ml-20 grid border-b pb-2 text-center font-medium text-sm"
            style={{ gridTemplateColumns: `repeat(${lanes}, 1fr)` }}
          >
            <span>{t.runs.app}</span>
            {systems.map((s) => (
              <span key={s} className="truncate px-1" title={nameOf(s)}>
                {nameOf(s)}
              </span>
            ))}
          </div>
          {hops.map((h) => {
            const lane = systems.indexOf(h.systemId) + 1;
            const bad = h.message.error !== '' || h.message.faults.length > 0;
            const m = h.message;
            return (
              <button
                key={h.seq}
                type="button"
                aria-expanded={open === h.seq}
                onClick={() => setOpen(open === h.seq ? null : h.seq)}
                className={cn(
                  'flex h-11 w-full text-left outline-none hover:bg-muted/60 focus-visible:bg-muted',
                  open === h.seq && 'bg-primary/8',
                )}
              >
                <span className="w-20 shrink-0 self-center pr-3 text-right font-mono text-muted-foreground text-xs tabular-nums">
                  +{duration(h.ts - t0)}
                </span>
                <span className="relative flex-1 self-stretch">
                  {Array.from({ length: lanes }, (_, i) => (
                    <span key={i} className="absolute inset-y-0 border-l" style={{ left: `${center(i)}%` }} />
                  ))}
                  <span
                    className={cn(
                      'absolute bottom-2.5 border-t-2',
                      bad
                        ? 'border-bad text-bad'
                        : h.toSystem
                          ? 'border-primary text-primary'
                          : 'border-busy text-busy',
                    )}
                    style={{ left: `${center(0)}%`, right: `${100 - center(lane)}%` }}
                  >
                    <span
                      className={cn(
                        'absolute -top-[5px] size-2 rotate-45 border-current',
                        h.toSystem ? 'right-0 border-t-2 border-r-2' : 'left-0 border-b-2 border-l-2',
                      )}
                    />
                  </span>
                  <span
                    className="absolute top-1 flex items-center justify-center gap-1.5 px-3 text-xs"
                    style={{ left: `${center(lane - 1)}%`, right: `${100 - center(lane)}%` }}
                  >
                    <span className={cn('truncate', bad && 'text-bad')}>
                      {m.phase === 'response'
                        ? m.status || t.systems.reply
                        : m.address || m.operation || channelOf(m.channelId)}
                    </span>
                    {m.faults.map((f) => (
                      <Badge key={f} tone="bad">
                        {t.fault[f as 'delay'] ?? f}
                      </Badge>
                    ))}
                    {h.transitMs !== null && (
                      <span className="whitespace-nowrap font-mono text-muted-foreground tabular-nums">
                        {duration(Math.max(0, h.transitMs))}
                      </span>
                    )}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
      {shown && <MessageDetail message={shown.message} />}
    </div>
  );
}

function Messages({ runId, snapshot, live }: { runId: string; snapshot: RunSnapshot; live: boolean }) {
  const { t } = useLocale();
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [typed, setTyped] = useState('');
  const [text, setText] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setText(typed), 300);
    return () => clearTimeout(timer);
  }, [typed]);
  const q = useInfiniteQuery({
    queryKey: ['runs', 'messages', runId, onlyProblems, text],
    queryFn: ({ pageParam }) =>
      call('trace.query', { runId, limit: 500, offset: pageParam, onlyProblems, ...(text ? { text } : {}) }),
    initialPageParam: 0,
    getNextPageParam: nextPage,
    placeholderData: keepPreviousData,
    refetchInterval: live ? 1500 : false,
  });
  const names = new Map(snapshot.defs.channels.map((c) => [c.id, c.name]));
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Input
          aria-label={t.common.search}
          placeholder={t.common.search}
          className="min-w-40 flex-[0_1_24rem]"
          value={typed}
          maxLength={200}
          onChange={(e) => setTyped(e.target.value)}
        />
        <Toggle label={t.runs.onlyProblems} checked={onlyProblems} onChange={setOnlyProblems} />
        <span className="text-muted-foreground text-xs tabular-nums">
          {(q.data?.pages[0]?.total ?? 0).toLocaleString()}
        </span>
      </div>
      <MessageList messages={q.data?.pages.flatMap((p) => p.items) ?? []} nameOf={(id) => names.get(id) ?? '?'} />
      {q.hasNextPage && (
        <Button className="justify-self-center" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
          {t.common.more}
        </Button>
      )}
    </div>
  );
}
