import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Play, Plus, Square, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { Charts, Figures } from '@/components/chart.tsx';
import { ConfirmRemove } from '@/components/confirm.tsx';
import { EnvironmentSelect, useChosenEnvironment } from '@/components/environment-select.tsx';
import { KeyValues } from '@/components/key-values.tsx';
import { DetailHeader, ListItem, MasterDetail } from '@/components/master-detail.tsx';
import { RunBadge } from '@/components/run-badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Badge, Columns, Empty, FIELDS, Field, PageBody, Section, Toggle } from '@/components/ui/misc.tsx';
import { NumberInput } from '@/components/ui/number.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { type Defs, useDefinitions } from '@/lib/definitions.ts';
import { useDraft } from '@/lib/draft.ts';
import { useHistory } from '@/lib/monitor.ts';
import { useAct, useEntities, useSave } from '@/lib/queries.ts';
import { leave, openRun, show, useStore } from '@/lib/store.ts';
import { duration, newId } from '@/lib/utils.ts';
import type { LoadStatus } from '../../shared/ipc.ts';
import { metricLabel, metricValue } from '../../shared/metric-names.ts';
import { LoadTest } from '../../shared/model.ts';
import {
  ChannelField,
  firstOperation,
  NumberField,
  OperationFields,
  PickField,
  TextField,
} from './designer/fields.tsx';

export function LoadsPage() {
  const { t } = useLocale();
  const { items, loaded } = useEntities('loadTests');
  const open = useStore((s) => s.open.loadTests);
  const live = useStore((s) => s.monitor?.loads);
  const save = useSave();
  const current = items.find((l) => l.id === open) ?? items[0];
  const create = async () => {
    const value = LoadTest.parse({ id: newId(), name: t.loads.create });
    await save.mutateAsync({ kind: 'loadTests', value, quiet: true });
    show('loadTests', value.id);
  };
  if (!loaded) return <Empty>{t.common.loading}</Empty>;
  return (
    <MasterDetail
      title={t.loads.title}
      actions={
        <Button
          size="icon"
          variant="ghost"
          aria-label={t.loads.create}
          title={t.loads.create}
          onClick={() => leave(() => void create())}
        >
          <Plus />
        </Button>
      }
      list={items.map((l) => (
        <ListItem key={l.id} active={l.id === current?.id} onClick={() => leave(() => show('loadTests', l.id))}>
          <span className="min-w-0 flex-1 truncate">{l.name}</span>
          {live?.some((x) => x.loadTestId === l.id) && <Badge tone="busy">{t.monitor.active}</Badge>}
        </ListItem>
      ))}
    >
      {current ? <LoadDetail key={current.id} saved={current} /> : <Empty>{t.loads.choose}</Empty>}
    </MasterDetail>
  );
}

function LoadDetail({ saved }: { saved: LoadTest }) {
  const { t } = useLocale();
  const l = t.loads;
  const defs = useDefinitions();
  const workflows = useEntities('workflows').items;
  const { draft: d, setDraft, dirty } = useDraft(saved);
  const [removing, setRemoving] = useState(false);
  const save = useSave();
  const { act, busy } = useAct();
  const environmentId = useChosenEnvironment(defs);
  const live = useStore((s) => s.monitor?.loads.find((x) => x.loadTestId === saved.id)) ?? null;
  if (!d) return null;
  const set = (changes: Partial<LoadTest>) => setDraft((x) => ({ ...x, ...changes }));
  const ready = d.target === 'channel' ? d.channelId !== null && d.operation !== '' : d.workflowId !== null;
  const start = () =>
    act(async () => {
      if (dirty) await save.mutateAsync({ kind: 'loadTests', value: d, quiet: true });
      await call('load.start', { loadTestId: saved.id, environmentId });
    });
  return (
    <>
      <DetailHeader title={saved.name} dirty={dirty} unsavedLabel={t.common.unsaved}>
        <Button size="icon" variant="danger" aria-label={t.common.remove} onClick={() => setRemoving(true)}>
          <Trash2 />
        </Button>
        <Button disabled={!dirty || !d.name.trim()} onClick={() => save.mutate({ kind: 'loadTests', value: d })}>
          {t.common.save}
        </Button>
        <EnvironmentSelect defs={defs} />
        {live ? (
          <Button
            variant="danger"
            className="border"
            disabled={busy}
            onClick={() => void act(() => call('load.stop', { loadTestId: saved.id }))}
          >
            <Square />
            {t.common.stop}
          </Button>
        ) : (
          <Button variant="primary" disabled={busy || !ready} onClick={() => void start()}>
            <Play />
            {l.start}
          </Button>
        )}
      </DetailHeader>
      <PageBody>
        {live ? <LiveLoad live={live} /> : <LastResult id={saved.id} />}
        <Columns>
          <Section panel title={t.common.basics}>
            <div className={FIELDS}>
              <Field label={t.common.name}>
                {(id) => (
                  <Input id={id} value={d.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} />
                )}
              </Field>
              <PickField
                label={l.target}
                value={d.target}
                onChange={(target) => set({ target: target as 'channel' })}
                options={[
                  { value: 'channel', label: l.targetChannel },
                  { value: 'workflow', label: l.targetWorkflow },
                ]}
              />
            </div>
            {d.target === 'channel' ? (
              <div className={FIELDS}>
                <ChannelField
                  label={t.form.channel}
                  value={d.channelId ?? ''}
                  defs={defs}
                  onChange={(channelId) =>
                    set({ channelId, operation: firstOperation(defs, channelId), params: {}, address: '' })
                  }
                />
                {d.channelId && (
                  <OperationFields
                    value={{ ...d, channelId: d.channelId }}
                    defs={defs}
                    owner={d.name}
                    payloadHint={l.payloadHint}
                    set={(c) => set(c as Partial<LoadTest>)}
                  />
                )}
              </div>
            ) : (
              <div className="grid gap-3">
                <PickField
                  label={t.nav.workflow}
                  value={d.workflowId ?? ''}
                  placeholder={t.form.chooseWorkflow}
                  onChange={(workflowId) => set({ workflowId })}
                  options={workflows.map((w) => ({ value: w.id, label: w.name }))}
                />
                <Section title={t.form.workflowInput}>
                  <KeyValues value={d.input} onChange={(input) => set({ input })} valuePlaceholder="{{seq}}" />
                </Section>
              </div>
            )}
          </Section>
          <Stages value={d} set={set} />
        </Columns>
        <Columns>
          <Section panel title={t.designer.engineSettings}>
            <div className={FIELDS}>
              <NumberField
                label={l.workers}
                min={1}
                max={16}
                value={d.workers}
                onChange={(workers) => set({ workers })}
              />
              <NumberField
                label={l.connections}
                min={1}
                max={1000}
                value={d.connections}
                onChange={(connections) => set({ connections })}
              />
              <NumberField
                label={l.batchSize}
                min={1}
                max={5000}
                value={d.batchSize}
                onChange={(batchSize) => set({ batchSize })}
              />
              <NumberField
                label={l.maxInFlight}
                min={1}
                max={100_000}
                value={d.maxInFlight}
                onChange={(maxInFlight) => set({ maxInFlight })}
              />
            </div>
          </Section>
          <Section panel title={l.limits}>
            <div className={FIELDS}>
              {(
                [
                  ['minRate', 1e9, false],
                  ['maxP95Ms', 1e9, false],
                  ['maxP99Ms', 1e9, false],
                  ['maxErrorRate', 1, false],
                  ['maxLost', 1e9, true],
                  ['maxDuplicates', 1e9, true],
                ] as const
              ).map(([k, max, integer]) => (
                <NumberField
                  key={k}
                  label={l[k]}
                  max={max}
                  integer={integer}
                  value={d.limits[k]}
                  onChange={(v) => set({ limits: { ...d.limits, [k]: v } })}
                />
              ))}
            </div>
          </Section>
        </Columns>
        {d.target === 'channel' && <Measure value={d} defs={defs} set={set} />}
      </PageBody>
      <ConfirmRemove
        open={removing}
        onClose={() => setRemoving(false)}
        kind="loadTests"
        id={saved.id}
        name={saved.name}
        onRemoved={() => show('loadTests', null)}
      />
    </>
  );
}

function Stages({ value: d, set }: { value: LoadTest; set: (c: Partial<LoadTest>) => void }) {
  const { t, lang } = useLocale();
  const l = t.loads;
  const setStage = (at: number, changes: object) =>
    set({ stages: d.stages.map((s, i) => (i === at ? { ...s, ...changes } : s)) });
  let from = d.startRate;
  let total = 0;
  let seconds = 0;
  const points = [{ x: 0, y: d.startRate }];
  for (const s of d.stages) {
    total += ((from + s.rate) / 2) * s.seconds;
    seconds += s.seconds;
    from = s.rate;
    points.push({ x: seconds, y: s.rate });
  }
  const top = Math.max(1, ...points.map((p) => p.y));
  return (
    <Section
      panel
      title={l.stages}
      action={
        <Button
          size="sm"
          variant="ghost"
          disabled={d.stages.length >= 50}
          onClick={() => set({ stages: [...d.stages, { seconds: 30, rate: d.stages.at(-1)!.rate }] })}
        >
          <Plus />
          {l.addStage}
        </Button>
      }
    >
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-5">
        <div className="grid content-start gap-1.5">
          <NumberField
            label={l.startRate}
            integer={false}
            max={1_000_000}
            value={d.startRate}
            onChange={(startRate) => set({ startRate })}
          />
          <div className="grid grid-cols-[1fr_1fr_2rem] items-end gap-1.5 pt-2 font-medium text-muted-foreground text-xs">
            <span>{l.seconds}</span>
            <span>{l.rate}</span>
          </div>
          {d.stages.map((s, i) => (
            <div key={i} className="grid grid-cols-[1fr_1fr_2rem] gap-1.5" data-testid="stage">
              <NumberInput
                aria-label={l.seconds}
                min={1}
                max={604_800}
                value={s.seconds}
                onChange={(v) => setStage(i, { seconds: v })}
              />
              <NumberInput
                aria-label={l.rate}
                integer={false}
                max={1_000_000}
                value={s.rate}
                onChange={(rate) => setStage(i, { rate })}
              />
              <Button
                size="icon"
                variant="ghost"
                aria-label={t.common.remove}
                disabled={d.stages.length === 1}
                onClick={() => set({ stages: d.stages.filter((_, k) => k !== i) })}
              >
                <X />
              </Button>
            </div>
          ))}
        </div>
        <figure className="grid content-start gap-1">
          <figcaption className="flex flex-wrap justify-between gap-x-3 text-muted-foreground text-xs">
            <span>{l.plan}</span>
            <span className="tabular-nums">
              {duration(seconds * 1000)} · {l.planned} {Math.round(total).toLocaleString(lang)}
            </span>
          </figcaption>
          <div className="relative">
            <svg
              viewBox="0 0 400 96"
              preserveAspectRatio="none"
              role="img"
              aria-label={l.plan}
              className="h-(--chart-height) w-full overflow-visible"
            >
              {[8, 52, 96].map((y) => (
                <line key={y} x1={0} x2={400} y1={y} y2={y} stroke="var(--border)" vectorEffect="non-scaling-stroke" />
              ))}
              <polyline
                points={points.map((p) => `${(p.x / seconds) * 400},${96 - (p.y / top) * 88}`).join(' ')}
                fill="none"
                stroke="var(--primary)"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            <span className="absolute top-2 left-0 bg-background/70 pr-1 text-[11px] text-muted-foreground tabular-nums leading-none">
              {metricValue('rate', top)}
            </span>
          </div>
        </figure>
      </div>
    </Section>
  );
}

function Measure({ value: d, defs, set }: { value: LoadTest; defs: Defs; set: (c: Partial<LoadTest>) => void }) {
  const { t } = useLocale();
  const l = t.loads;
  const m = d.measure;
  const change = (changes: object) => set({ measure: { ...m!, ...changes } });
  return (
    <Section
      panel
      title={l.measure}
      action={
        <Toggle
          label={t.common.enabled}
          checked={m !== null}
          disabled={defs.channels.length === 0}
          onChange={(on) =>
            set({
              measure: on ? LoadTest.shape.measure.parse({ channelId: d.channelId ?? defs.channels[0]!.id }) : null,
            })
          }
        />
      }
    >
      <p className="text-muted-foreground text-xs">{l.measureHelp}</p>
      {m && (
        <div className={FIELDS}>
          <ChannelField
            label={t.form.channel}
            value={m.channelId}
            defs={defs}
            onChange={(channelId) => change({ channelId })}
          />
          <TextField label={t.form.addressFilter} value={m.address} onChange={(address) => change({ address })} />
          <TextField label={l.seqPath} value={m.seqPath} onChange={(seqPath) => change({ seqPath })} />
          <TextField label={l.sentAtPath} value={m.sentAtPath} onChange={(sentAtPath) => change({ sentAtPath })} />
          <NumberField label={l.waitMs} max={600_000} value={m.waitMs} onChange={(waitMs) => change({ waitMs })} />
        </div>
      )}
    </Section>
  );
}

function LiveLoad({ live }: { live: LoadStatus }) {
  const { t, lang } = useLocale();
  const points = useHistory(`load:${live.runId}`, 10);
  const f = live.figures;
  const part = Math.min(1, (f.seconds * 1000) / live.durationMs);
  return (
    <div className="grid gap-4 rounded-lg border bg-surface p-4" data-testid="load-live">
      <div className="grid gap-1">
        <div className="flex flex-wrap justify-between gap-x-3 text-muted-foreground text-xs tabular-nums">
          <span>{live.finishing ? t.loads.finishing : t.monitor.active}</span>
          <span>
            {duration(f.seconds * 1000)} / {duration(live.durationMs)}
          </span>
        </div>
        <div className="h-1.5 rounded-full bg-muted">
          <div className="h-1.5 rounded-full bg-primary" style={{ width: `${part * 100}%` }} />
        </div>
      </div>
      <Figures
        items={(
          ['sent', 'ok', 'failed', 'rate', 'p95', 'p99', 'inFlight', 'behindMs', 'received', 'e2eP99'] as const
        ).map((k) => [metricLabel(k, lang), metricValue(k, f[k]), k === 'failed' && f[k] > 0 ? 'bad' : undefined])}
      />
      <Charts points={points} metrics={['perSecond', 'p95', 'p99', 'inFlight']} />
      {live.errors.length > 0 && (
        <ul className="grid gap-1 text-bad text-xs">
          {live.errors.map((e) => (
            <li key={e.text}>
              {e.count.toLocaleString()} × {e.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const RESULT = [
  'sent',
  'failed',
  'rate',
  'peakRate',
  'p50',
  'p95',
  'p99',
  'errorRate',
  'received',
  'lost',
  'duplicates',
  'e2eP95',
  'e2eP99',
];
function LastResult({ id }: { id: string }) {
  const { t, lang } = useLocale();
  const { data } = useQuery({
    queryKey: ['runs', 'last', id],
    queryFn: () => call('run.list', { kind: 'load', subjectId: id, limit: 1 }),
  });
  const run = data?.items[0];
  if (!run) return null;
  const m = run.summary?.metrics ?? {};
  return (
    <Section
      panel
      title={
        <span className="flex flex-wrap items-center gap-x-2">
          {t.loads.lastResult} <RunBadge status={run.status} />
          <span className="font-normal text-muted-foreground text-xs">
            {new Date(run.startedAt).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'medium' })}
          </span>
        </span>
      }
      action={
        <Button size="sm" variant="ghost" onClick={() => openRun(run.id)}>
          {t.designer.openRun}
          <ArrowRight />
        </Button>
      }
    >
      <div data-testid="load-result">
        {run.summary?.firstError && <p className="pb-3 text-bad text-sm">{run.summary.firstError}</p>}
        <Figures
          items={RESULT.filter((k) => m[k] !== undefined).map((k) => [
            metricLabel(k, lang),
            metricValue(k, m[k]!),
            (k === 'failed' || k === 'lost') && m[k]! > 0 ? 'bad' : undefined,
          ])}
        />
      </div>
    </Section>
  );
}
