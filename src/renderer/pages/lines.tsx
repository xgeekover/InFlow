import { ArrowLeft, ArrowRight, Copy, Play, Plus, Square, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Charts, Figures } from '@/components/chart.tsx';
import { ConfirmRemove } from '@/components/confirm.tsx';
import { EnvironmentSelect, useChosenEnvironment } from '@/components/environment-select.tsx';
import { KeyValues } from '@/components/key-values.tsx';
import { DetailHeader, ListItem, MasterDetail } from '@/components/master-detail.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import { Badge, Columns, Empty, FIELDS, Field, PageBody, Section, Toggle, type Tone } from '@/components/ui/misc.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { type Defs, useDefinitions } from '@/lib/definitions.ts';
import { useDraft } from '@/lib/draft.ts';
import { useHistory } from '@/lib/monitor.ts';
import { useAct, useEntities, useSave } from '@/lib/queries.ts';
import { leave, show, useStore } from '@/lib/store.ts';
import { cn, duration, newId } from '@/lib/utils.ts';
import type { LineStatus, StationView } from '../../shared/ipc.ts';
import { metricLabel, metricValue } from '../../shared/metric-names.ts';
import { Line, STATION_KINDS, Station, StationEvent } from '../../shared/model.ts';
import { ChannelField, firstOperation, NumberField, PickField, TextField } from './designer/fields.tsx';

export function LinesPage() {
  const { t } = useLocale();
  const { items, loaded } = useEntities('lines');
  const open = useStore((s) => s.open.lines);
  const live = useStore((s) => s.monitor?.lines);
  const save = useSave();
  const current = items.find((l) => l.id === open) ?? items[0];
  const create = async () => {
    const line = Line.parse({
      id: newId(),
      name: t.lines.create,
      stations: (['source', 'conveyor', 'machine', 'inspection', 'sink'] as const).map((kind) => ({
        id: newId(),
        name: t.lines.kind[kind],
        kind,
        ...(kind === 'conveyor' ? { capacity: 5, cycleMs: 2000 } : {}),
      })),
    });
    await save.mutateAsync({ kind: 'lines', value: line, quiet: true });
    show('lines', line.id);
  };
  if (!loaded) return <Empty>{t.common.loading}</Empty>;
  return (
    <MasterDetail
      title={t.lines.title}
      actions={
        <Button
          size="icon"
          variant="ghost"
          aria-label={t.lines.create}
          title={t.lines.create}
          onClick={() => leave(() => void create())}
        >
          <Plus />
        </Button>
      }
      list={items.map((l) => (
        <ListItem key={l.id} active={l.id === current?.id} onClick={() => leave(() => show('lines', l.id))}>
          <span className="min-w-0 flex-1 truncate">{l.name}</span>
          {live?.some((x) => x.lineId === l.id) && <Badge tone="ok">{t.monitor.active}</Badge>}
        </ListItem>
      ))}
    >
      {current ? <LineDetail key={current.id} saved={current} /> : <Empty>{t.lines.choose}</Empty>}
    </MasterDetail>
  );
}

function LineDetail({ saved }: { saved: Line }) {
  const { t } = useLocale();
  const l = t.lines;
  const defs = useDefinitions();
  const { draft, setDraft, dirty } = useDraft(saved);
  const [removing, setRemoving] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const save = useSave();
  const { act, busy } = useAct();
  const environmentId = useChosenEnvironment(defs);
  const live = useStore((s) => s.monitor?.lines.find((x) => x.lineId === saved.id)) ?? null;
  if (!draft) return null;
  const at = draft.stations.findIndex((s) => s.id === picked);
  const station = draft.stations[at];
  const set = (changes: Partial<Line>) => setDraft((d) => ({ ...d, ...changes }));
  const setStation = (changes: Partial<Station>) =>
    set({ stations: draft.stations.map((s, i) => (i === at ? { ...s, ...changes } : s)) });
  const insert = (s: Station) => {
    set({ stations: draft.stations.toSpliced(at < 0 ? draft.stations.length : at + 1, 0, s) });
    setPicked(s.id);
  };
  const move = (by: number) => {
    const next = draft.stations.toSpliced(at, 1);
    next.splice(at + by, 0, station!);
    set({ stations: next });
  };
  const start = () =>
    act(async () => {
      if (dirty) await save.mutateAsync({ kind: 'lines', value: draft, quiet: true });
      await call('line.start', { lineId: saved.id, environmentId });
    });
  return (
    <>
      <DetailHeader title={saved.name} dirty={dirty} unsavedLabel={t.common.unsaved}>
        <Button size="icon" variant="danger" aria-label={t.common.remove} onClick={() => setRemoving(true)}>
          <Trash2 />
        </Button>
        <Button disabled={!dirty || !draft.name.trim()} onClick={() => save.mutate({ kind: 'lines', value: draft })}>
          {t.common.save}
        </Button>
        <EnvironmentSelect defs={defs} />
        {live ? (
          <Button
            variant="danger"
            className="border"
            disabled={busy}
            onClick={() => void act(() => call('line.stop', { lineId: saved.id }))}
          >
            <Square />
            {l.stop}
          </Button>
        ) : (
          <Button variant="primary" disabled={busy || draft.stations.length === 0} onClick={() => void start()}>
            <Play />
            {l.start}
          </Button>
        )}
      </DetailHeader>
      <PageBody>
        {live && <LiveLine live={live} />}
        <Section
          panel
          title={`${l.stations} ${draft.stations.length}`}
          action={
            <Button
              size="sm"
              onClick={() => insert(Station.parse({ id: newId(), name: l.kind.machine, kind: 'machine' }))}
              disabled={draft.stations.length >= 200}
            >
              <Plus />
              {l.addStation}
            </Button>
          }
        >
          <ol className="grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-y-3" data-testid="stations">
            {draft.stations.map((s, i) => (
              <li key={s.id} className="flex min-w-0 items-center">
                <StationCard
                  station={s}
                  live={live?.stations.find((x) => x.id === s.id) ?? null}
                  active={s.id === picked}
                  onClick={() => setPicked(s.id === picked ? null : s.id)}
                />
                <ArrowRight
                  aria-hidden
                  className={cn(
                    'mx-1 size-3.5 shrink-0 text-muted-foreground',
                    i === draft.stations.length - 1 && 'invisible',
                  )}
                />
              </li>
            ))}
          </ol>
          <p className="text-muted-foreground text-xs">{l.layoutHint}</p>
        </Section>
        {station ? (
          <Section
            panel
            title={station.name}
            action={
              <div className="flex">
                <Button
                  size="iconSm"
                  variant="ghost"
                  aria-label={l.up}
                  title={l.up}
                  disabled={at === 0}
                  onClick={() => move(-1)}
                >
                  <ArrowLeft />
                </Button>
                <Button
                  size="iconSm"
                  variant="ghost"
                  aria-label={l.down}
                  title={l.down}
                  disabled={at === draft.stations.length - 1}
                  onClick={() => move(1)}
                >
                  <ArrowRight />
                </Button>
                <Button
                  size="iconSm"
                  variant="ghost"
                  aria-label={l.copyStation}
                  title={l.copyStation}
                  onClick={() => insert({ ...structuredClone(station), id: newId() })}
                >
                  <Copy />
                </Button>
                <Button
                  size="iconSm"
                  variant="danger"
                  aria-label={t.common.remove}
                  onClick={() => {
                    set({ stations: draft.stations.filter((s) => s.id !== picked) });
                    setPicked(null);
                  }}
                >
                  <Trash2 />
                </Button>
              </div>
            }
          >
            <StationForm key={station.id} station={station} defs={defs} set={setStation} />
          </Section>
        ) : (
          <Columns>
            <Section panel title={l.properties}>
              <div className={FIELDS}>
                <Field label={t.common.name}>
                  {(id) => (
                    <Input id={id} value={draft.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} />
                  )}
                </Field>
                <TextField
                  label={l.itemId}
                  value={draft.itemId}
                  maxLength={500}
                  onChange={(itemId) => set({ itemId })}
                />
                <NumberField
                  label={l.items}
                  max={10_000_000}
                  value={draft.items}
                  onChange={(items) => set({ items })}
                />
                <NumberField
                  label={l.speed}
                  integer={false}
                  min={0.1}
                  max={100}
                  value={draft.speed}
                  onChange={(speed) => set({ speed })}
                />
                <NumberField label={l.seed} max={2_147_483_647} value={draft.seed} onChange={(seed) => set({ seed })} />
              </div>
              <Field label={t.common.description}>
                {(id) => (
                  <Textarea
                    id={id}
                    className="font-sans text-sm"
                    maxLength={4000}
                    value={draft.description}
                    onChange={(e) => set({ description: e.target.value })}
                  />
                )}
              </Field>
            </Section>
            <Section panel title={l.attributes}>
              <KeyValues value={draft.attributes} onChange={(attributes) => set({ attributes })} />
            </Section>
          </Columns>
        )}
      </PageBody>
      <ConfirmRemove
        open={removing}
        onClose={() => setRemoving(false)}
        kind="lines"
        id={saved.id}
        name={saved.name}
        onRemoved={() => show('lines', null)}
      />
    </>
  );
}

function LiveLine({ live }: { live: LineStatus }) {
  const { t, lang } = useLocale();
  const points = useHistory(`line:${live.lineId}`, 10);
  return (
    <div className="grid gap-4 rounded-lg border bg-surface p-4" data-testid="line-live">
      <Figures
        items={[
          [
            t.lines.progress,
            `${live.finished.toLocaleString()}${live.items > 0 ? ` / ${live.items.toLocaleString()}` : ''}`,
          ],
          [t.lines.inside, live.inside.toLocaleString()],
          [t.lines.rejected, live.rejected.toLocaleString()],
          [t.lines.lead, duration(live.avgLeadMs)],
          [t.lines.sent, live.sent.toLocaleString()],
          [t.lines.failedSends, live.failed.toLocaleString(), live.failed > 0 ? 'bad' : undefined],
          [metricLabel('skipped', lang), metricValue('skipped', live.skipped)],
        ]}
      />
      {live.lastError && <p className="text-bad text-xs">{live.lastError}</p>}
      <Charts points={points} metrics={['finished', 'inside', 'down']} />
    </div>
  );
}

const TONES: Record<StationView['state'], Tone> = {
  idle: 'plain',
  busy: 'ok',
  blocked: 'warn',
  down: 'bad',
  waiting: 'busy',
};
function StationCard({
  station: s,
  live,
  active,
  onClick,
}: {
  station: Station;
  live: StationView | null;
  active: boolean;
  onClick: () => void;
}) {
  const { t } = useLocale();
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      data-testid="station"
      className={cn(
        'grid min-w-0 flex-1 gap-1 rounded-md border bg-surface px-2.5 py-2 text-left text-xs outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring',
        active && 'border-primary ring-1 ring-primary',
      )}
    >
      <span className="truncate font-medium text-sm">{s.name}</span>
      {live ? (
        <>
          <span className="flex items-center justify-between gap-1">
            <Badge tone={TONES[live.state]}>{t.lines.state[live.state]}</Badge>
            <span className="tabular-nums">
              {live.inside}/{live.capacity}
            </span>
          </span>
          <span className="flex justify-between text-muted-foreground tabular-nums">
            <span>{live.done.toLocaleString()}</span>
            <span title={t.lines.busyShare}>{Math.round(live.busy * 100)}%</span>
          </span>
        </>
      ) : (
        <span className="text-muted-foreground">
          {t.lines.kind[s.kind]} · {duration(s.cycleMs)}
        </span>
      )}
    </button>
  );
}

function StationForm({ station: s, defs, set }: { station: Station; defs: Defs; set: (c: Partial<Station>) => void }) {
  const { t } = useLocale();
  const l = t.lines;
  const works = s.kind === 'machine' || s.kind === 'robot' || s.kind === 'inspection';
  const setEvent = (at: number, changes: Partial<StationEvent>) =>
    set({ events: s.events.map((e, i) => (i === at ? { ...e, ...changes } : e)) });
  return (
    <div className="grid gap-5" data-testid="station-form">
      <div className={FIELDS}>
        <Field label={t.common.name}>
          {(id) => <Input id={id} value={s.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} />}
        </Field>
        <PickField
          label={t.systems.role}
          value={s.kind}
          onChange={(kind) => set({ kind: kind as Station['kind'] })}
          options={STATION_KINDS.map((k) => ({ value: k, label: l.kind[k] }))}
        />
        <NumberField
          label={s.kind === 'source' ? l.interval : s.kind === 'conveyor' ? l.travel : l.cycleMs}
          min={1}
          max={3_600_000}
          value={s.cycleMs}
          onChange={(cycleMs) => set({ cycleMs })}
        />
        <NumberField label={l.jitter} integer={false} max={1} value={s.jitter} onChange={(jitter) => set({ jitter })} />
        <NumberField
          label={l.capacity}
          min={1}
          max={10_000}
          value={s.capacity}
          onChange={(capacity) => set({ capacity })}
        />
        <NumberField label={l.mtbfMs} max={604_800_000} value={s.mtbfMs} onChange={(mtbfMs) => set({ mtbfMs })} />
        <NumberField label={l.mttrMs} max={604_800_000} value={s.mttrMs} onChange={(mttrMs) => set({ mttrMs })} />
        {works && (
          <NumberField
            label={l.rejectRate}
            integer={false}
            max={1}
            value={s.rejectRate}
            onChange={(rejectRate) => set({ rejectRate })}
          />
        )}
        <NumberField label={l.statusMs} max={3_600_000} value={s.statusMs} onChange={(statusMs) => set({ statusMs })} />
      </div>
      <Section
        title={l.permit}
        action={
          <Toggle
            label={t.common.enabled}
            checked={s.permit !== null}
            disabled={defs.channels.length === 0}
            onChange={(on) =>
              set({
                permit: on ? Station.shape.permit.parse({ channelId: defs.channels[0]!.id }) : null,
              })
            }
          />
        }
      >
        <p className="text-muted-foreground text-xs">{l.permitHelp}</p>
        {s.permit && (
          <div className={FIELDS}>
            <ChannelField
              label={t.form.channel}
              value={s.permit.channelId}
              defs={defs}
              onChange={(channelId) => set({ permit: { ...s.permit!, channelId } })}
            />
            <PickField
              label={l.permitSide}
              value={s.permit.side}
              onChange={(side) => set({ permit: { ...s.permit!, side: side as 'system' } })}
              options={[
                { value: 'system', label: l.permitSystem },
                { value: 'peer', label: l.permitPeer },
              ]}
            />
            <TextField
              label={t.form.addressFilter}
              value={s.permit.address}
              onChange={(address) => set({ permit: { ...s.permit!, address } })}
            />
            <TextField
              label={l.itemKey}
              value={s.permit.itemKey}
              onChange={(itemKey) => set({ permit: { ...s.permit!, itemKey } })}
            />
            <NumberField
              label={l.timeout}
              min={100}
              max={3_600_000}
              value={s.permit.timeoutMs}
              onChange={(timeoutMs) => set({ permit: { ...s.permit!, timeoutMs } })}
            />
          </div>
        )}
      </Section>
      <Section
        title={l.events}
        action={
          <Button
            size="sm"
            variant="ghost"
            disabled={defs.channels.length === 0 || s.events.length >= 20}
            onClick={() => {
              const channel = defs.channels[0]!;
              const canAct = defs.manifestOf(channel.id)?.simulator !== 'none';
              const actor = canAct ? 'system' : 'peer';
              set({
                events: [
                  ...s.events,
                  StationEvent.parse({
                    on: 'done',
                    channelId: channel.id,
                    actor,
                    operation: firstOperation(defs, channel.id, actor),
                  }),
                ],
              });
            }}
          >
            <Plus />
            {l.addEvent}
          </Button>
        }
      >
        {s.events.map((e, i) => {
          const operations = defs.manifestOf(e.channelId)?.operations.filter((o) => o.actors.includes(e.actor)) ?? [];
          return (
            <div key={i} className={cn(FIELDS, 'rounded-md border p-3')} data-testid="station-event">
              <PickField
                label={l.when}
                value={e.on}
                onChange={(on) => setEvent(i, { on: on as 'done' })}
                options={StationEvent.shape.on.options.map((o) => ({ value: o, label: l.on[o] }))}
              />
              <ChannelField
                label={t.form.channel}
                value={e.channelId}
                defs={defs}
                onChange={(channelId) =>
                  setEvent(i, { channelId, operation: firstOperation(defs, channelId, e.actor) })
                }
              />
              <PickField
                label={l.actor}
                value={e.actor}
                onChange={(v) => {
                  const actor = v as 'system';
                  setEvent(i, { actor, operation: firstOperation(defs, e.channelId, actor) });
                }}
                options={[
                  { value: 'system', label: l.actorSystem },
                  { value: 'peer', label: l.actorPeer },
                ]}
              />
              {operations.length > 0 && (
                <OperationPick
                  value={e.operation}
                  operations={operations}
                  onChange={(operation) => setEvent(i, { operation })}
                />
              )}
              <TextField label={t.form.address} value={e.address} onChange={(address) => setEvent(i, { address })} />
              <Field label={l.payload} hint={l.payloadHint} className="col-span-full">
                {(id) => (
                  <Textarea
                    id={id}
                    rows={3}
                    value={e.payload}
                    onChange={(x) => setEvent(i, { payload: x.target.value })}
                  />
                )}
              </Field>
              <Button
                size="sm"
                variant="danger"
                className="col-span-full justify-self-end"
                onClick={() => set({ events: s.events.filter((_, k) => k !== i) })}
              >
                <Trash2 />
                {t.common.remove}
              </Button>
            </div>
          );
        })}
      </Section>
    </div>
  );
}

function OperationPick({
  value,
  operations,
  onChange,
}: {
  value: string;
  operations: { name: string; label: { ko: string; en: string } }[];
  onChange: (v: string) => void;
}) {
  const { t, lang } = useLocale();
  return (
    <PickField
      label={t.form.operation}
      value={value}
      onChange={onChange}
      options={operations.map((o) => ({ value: o.name, label: o.label[lang] }))}
    />
  );
}
