import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Boxes, Plug, Plus, Power, PowerOff, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Conditions } from '@/components/conditions.tsx';
import { ConfigForm, secretsStored } from '@/components/config-form.tsx';
import { ConfirmRemove } from '@/components/confirm.tsx';
import { KeyValues } from '@/components/key-values.tsx';
import { DetailHeader, ListItem, MasterDetail } from '@/components/master-detail.tsx';
import { MessageList } from '@/components/message-list.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import {
  Badge,
  Columns,
  Dialog,
  Empty,
  FIELDS,
  Field,
  PageBody,
  Section,
  TabPanel,
  Tabs,
  Toggle,
} from '@/components/ui/misc.tsx';
import { NumberInput } from '@/components/ui/number.tsx';
import { Select } from '@/components/ui/select.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { type Defs, useDefinitions } from '@/lib/definitions.ts';
import { fingerprint, useDraft } from '@/lib/draft.ts';
import { useErrorText, useSave } from '@/lib/queries.ts';
import { leave, toast, useStore } from '@/lib/store.ts';
import { cn, duration, newId } from '@/lib/utils.ts';
import type { AdapterManifest } from '../../core/port.ts';
import { Channel, type ConfigRecord, Generator, RuleAction, SimRule, System } from '../../shared/model.ts';

export function SystemsPage() {
  const { t } = useLocale();
  const defs = useDefinitions();
  const save = useSave();
  const [chosen, setPicked] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const { data: simulators = [] } = useQuery({ queryKey: ['simulators'], queryFn: () => call('simulator.list', null) });
  const select = (id: string) => leave(() => setPicked(id));
  const picked = [...defs.systems, ...defs.channels].some((x) => x.id === chosen) ? chosen : defs.systems[0]?.id;
  const system = defs.systems.find((s) => s.id === picked);
  const channel = defs.channels.find((c) => c.id === picked);

  const addSystem = () =>
    leave(async () => {
      const s = System.parse({ id: newId(), name: t.systems.newSystem, role: 'SYSTEM' });
      await save.mutateAsync({ kind: 'systems', value: s, quiet: true });
      setPicked(s.id);
    });
  const addChannel = async (protocol: string) => {
    const manifest = defs.manifests.find((m) => m.protocol === protocol)!;
    const c = Channel.parse({
      id: newId(),
      systemId: system?.id ?? channel?.systemId,
      name: manifest.label,
      protocol,
      virtualConfig: {},
      correlation: manifest.headers ? undefined : { source: 'none' },
    });
    setAdding(false);
    await save.mutateAsync({ kind: 'channels', value: c, quiet: true });
    setPicked(c.id);
  };

  return (
    <MasterDetail
      title={t.systems.title}
      actions={
        <>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t.systems.newSystem}
            title={t.systems.newSystem}
            onClick={addSystem}
          >
            <Plus />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t.systems.newChannel}
            title={t.systems.newChannel}
            disabled={!system && !channel}
            onClick={() => leave(() => setAdding(true))}
          >
            <Plug />
          </Button>
        </>
      }
      list={
        defs.systems.length === 0 ? (
          <p className="p-3 text-muted-foreground text-sm">{t.common.empty}</p>
        ) : (
          defs.systems.map((s) => (
            <div key={s.id} className="mb-1">
              <ListItem active={picked === s.id} onClick={() => select(s.id)}>
                <Boxes className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate font-medium">{s.name}</span>
                <span className="text-muted-foreground text-xs">{s.role}</span>
              </ListItem>
              {defs.channels
                .filter((c) => c.systemId === s.id)
                .map((c) => {
                  const on = simulators.find((x) => x.channelId === c.id);
                  return (
                    <ListItem key={c.id} active={picked === c.id} onClick={() => select(c.id)} className="pl-8">
                      <span className="min-w-0 flex-1 truncate">{c.name}</span>
                      {on && <span title={t.systems.running} className="size-2 rounded-full bg-ok" />}
                      <span className="hidden font-mono text-[11px] text-muted-foreground xl:inline">
                        {defs.manifests.find((m) => m.protocol === c.protocol)?.label ?? c.protocol}
                      </span>
                    </ListItem>
                  );
                })}
            </div>
          ))
        )
      }
    >
      {system ? (
        <SystemForm
          key={system.id}
          saved={system}
          defs={defs}
          onOpen={select}
          onAddChannel={() => leave(() => setAdding(true))}
        />
      ) : channel ? (
        <ChannelForm
          key={channel.id}
          saved={channel}
          defs={defs}
          simulator={simulators.find((x) => x.channelId === channel.id)}
        />
      ) : (
        <Empty>{t.systems.choose}</Empty>
      )}
      <Dialog open={adding} onClose={() => setAdding(false)} title={t.systems.newChannel}>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2">
          {defs.manifests.map((m) => (
            <Button
              key={m.protocol}
              className="h-auto min-h-10 justify-start whitespace-normal text-left"
              onClick={() => void addChannel(m.protocol)}
            >
              {m.label}
            </Button>
          ))}
        </div>
      </Dialog>
    </MasterDetail>
  );
}

function SystemForm({
  saved,
  defs,
  onOpen,
  onAddChannel,
}: {
  saved: System;
  defs: Defs;
  onOpen: (channelId: string) => void;
  onAddChannel: () => void;
}) {
  const { t } = useLocale();
  const { draft, setDraft, dirty } = useDraft(saved);
  const [removing, setRemoving] = useState(false);
  const save = useSave();
  if (!draft) return null;
  const channels = defs.channels.filter((c) => c.systemId === saved.id);
  return (
    <>
      <DetailHeader title={saved.name} dirty={dirty} unsavedLabel={t.common.unsaved}>
        <Button size="icon" variant="danger" aria-label={t.common.remove} onClick={() => setRemoving(true)}>
          <Trash2 />
        </Button>
        <Button
          variant="primary"
          disabled={!dirty || !draft.name.trim() || !draft.role.trim()}
          onClick={() => save.mutate({ kind: 'systems', value: draft })}
        >
          {t.common.save}
        </Button>
      </DetailHeader>
      <PageBody>
        <Columns>
          <Section panel title={t.common.basics}>
            <div className={FIELDS}>
              <Field label={t.common.name}>
                {(id) => (
                  <Input
                    id={id}
                    value={draft.name}
                    maxLength={120}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  />
                )}
              </Field>
              <Field label={t.systems.role}>
                {(id) => (
                  <Input
                    id={id}
                    list="roles"
                    value={draft.role}
                    maxLength={40}
                    onChange={(e) => setDraft({ ...draft, role: e.target.value })}
                  />
                )}
              </Field>
            </div>
            <datalist id="roles">
              {['ERP', 'MES', 'ROBOT', 'PLC', 'WMS', 'QMS', 'DB', 'BROKER'].map((r) => (
                <option key={r} value={r} />
              ))}
            </datalist>
            <Field label={t.common.description}>
              {(id) => (
                <Textarea
                  id={id}
                  className="font-sans text-sm"
                  value={draft.description}
                  maxLength={2000}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                />
              )}
            </Field>
          </Section>
          <Section
            panel
            title={`${t.systems.channels} ${channels.length}`}
            action={
              <Button size="sm" onClick={onAddChannel}>
                <Plug />
                {t.systems.newChannel}
              </Button>
            }
          >
            {channels.length === 0 && <p className="text-muted-foreground text-sm">{t.systems.noChannels}</p>}
            <div className="grid gap-1" data-testid="system-channels">
              {channels.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => onOpen(c.id)}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="min-w-0 flex-[1_1_8rem] font-medium">{c.name}</span>
                  <span className="font-mono text-muted-foreground text-xs">
                    {defs.manifests.find((m) => m.protocol === c.protocol)?.label ?? c.protocol}
                  </span>
                  {c.realConfig && <Badge tone="primary">{t.mode.useReal}</Badge>}
                  {c.virtualConfig && <Badge>{t.mode.useVirtual}</Badge>}
                </button>
              ))}
            </div>
          </Section>
        </Columns>
        {channels.length > 0 && (
          <Section panel title={t.systems.live}>
            <Live
              channelIds={channels.map((c) => c.id)}
              nameOf={(id) => channels.find((c) => c.id === id)?.name ?? '?'}
            />
          </Section>
        )}
      </PageBody>
      <ConfirmRemove
        open={removing}
        onClose={() => setRemoving(false)}
        kind="systems"
        id={saved.id}
        name={saved.name}
      />
    </>
  );
}

function ChannelForm({
  saved,
  defs,
  simulator,
}: {
  saved: Channel;
  defs: Defs;
  simulator: { state: string; reason: string; inUse: boolean } | undefined;
}) {
  const { t } = useLocale();
  const { draft, setDraft, dirty, latest } = useDraft(saved);
  const [tab, setTab] = useState('connection');
  const [removing, setRemoving] = useState(false);
  const save = useSave();
  const client = useQueryClient();
  const errorText = useErrorText();
  const environmentId = useStore((s) => s.environmentId);
  const environment = defs.environments.find((e) => e.id === environmentId)?.id ?? defs.environments[0]?.id ?? null;
  const manifest = defs.manifests.find((m) => m.protocol === saved.protocol);
  const toggle = useMutation({
    mutationFn: async () => {
      if (simulator) return call('simulator.stop', { channelId: saved.id });
      await secretsStored();
      const value = latest.current;
      if (value && fingerprint(value) !== fingerprint(saved))
        await save.mutateAsync({ kind: 'channels', value, quiet: true });
      return call('simulator.start', { channelId: saved.id, environmentId: environment });
    },
    onError: (e) => toast('bad', errorText(e)),
    onSettled: () => client.invalidateQueries({ queryKey: ['simulators'] }),
  });
  if (!draft || !manifest) return <Empty>{t.error.missingRef}</Empty>;
  const set = (changes: Partial<Channel>) => setDraft((d) => ({ ...d, ...changes }));
  const newest = async () => {
    await secretsStored();
    return latest.current ?? draft;
  };
  const hasSimulator = manifest.simulator !== 'none';
  return (
    <>
      <DetailHeader
        dirty={dirty}
        unsavedLabel={t.common.unsaved}
        title={
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate">
              {defs.systemName(saved.systemId)} / {saved.name}
            </span>
            <Badge className="font-mono">{manifest.label}</Badge>
          </span>
        }
      >
        {hasSimulator && (
          <Button
            onClick={() => toggle.mutate()}
            disabled={toggle.isPending || simulator?.inUse || (!simulator && !draft.virtualConfig)}
            title={simulator?.inUse ? t.systems.inUse : undefined}
          >
            {simulator ? <PowerOff /> : <Power />}
            {simulator ? t.systems.stop : t.systems.start}
          </Button>
        )}
        <Button size="icon" variant="danger" aria-label={t.common.remove} onClick={() => setRemoving(true)}>
          <Trash2 />
        </Button>
        <Button
          variant="primary"
          disabled={!dirty || !draft.name.trim()}
          onClick={async () => save.mutate({ kind: 'channels', value: await newest() })}
        >
          {t.common.save}
        </Button>
      </DetailHeader>
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'connection', label: t.systems.connection },
          ...(hasSimulator ? [{ value: 'behavior', label: t.systems.behavior }] : []),
          { value: 'live', label: t.systems.live },
        ]}
      >
        <TabPanel value="connection">
          <PageBody>
            <Section panel title={t.common.basics}>
              <div className={FIELDS}>
                <Field label={t.common.name}>
                  {(id) => (
                    <Input id={id} value={draft.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} />
                  )}
                </Field>
                {manifest.payload === 'bytes' && (
                  <>
                    <Field label={t.systems.format}>
                      {(id) => (
                        <Select
                          id={id}
                          value={draft.codec.format === 'schema' ? (draft.codec.schemaId ?? '') : draft.codec.format}
                          onChange={(v) =>
                            set({
                              codec: {
                                ...draft.codec,
                                ...(v === 'json' || v === 'text' || v === 'hex'
                                  ? { format: v, schemaId: null }
                                  : { format: 'schema' as const, schemaId: v }),
                              },
                            })
                          }
                          options={[
                            ...['json', 'text', 'hex'].map((v) => ({ value: v, label: v.toUpperCase() })),
                            ...defs.schemas
                              .filter((s) => s.format === 'fixed' || s.format === 'delimited')
                              .map((s) => ({ value: s.id, label: `${s.name} (${t.interfaces[s.format]})` })),
                          ]}
                        />
                      )}
                    </Field>
                    <Field label={t.systems.encoding}>
                      {(id) => (
                        <Select
                          id={id}
                          value={draft.codec.encoding}
                          onChange={(v) => set({ codec: { ...draft.codec, encoding: v as 'utf8' } })}
                          options={['utf8', 'latin1', 'euc-kr'].map((v) => ({ value: v, label: v.toUpperCase() }))}
                        />
                      )}
                    </Field>
                  </>
                )}
                <Field label={t.systems.correlation}>
                  {(id) => (
                    <Select
                      id={id}
                      value={draft.correlation.source}
                      onChange={(source) =>
                        set({
                          correlation: {
                            source: source as 'header',
                            key: source === 'header' ? 'x-correlation-id' : source === 'payload' ? 'correlationId' : '',
                          },
                        })
                      }
                      options={[
                        ...(manifest.headers ? [{ value: 'header', label: t.systems.corrHeader }] : []),
                        { value: 'payload', label: t.systems.corrPayload },
                        { value: 'none', label: t.systems.corrNone },
                      ]}
                    />
                  )}
                </Field>
                {draft.correlation.source !== 'none' && (
                  <Field label={t.systems.corrKey}>
                    {(id) => (
                      <Input
                        id={id}
                        className="font-mono text-xs"
                        value={draft.correlation.key}
                        onChange={(e) => set({ correlation: { ...draft.correlation, key: e.target.value } })}
                      />
                    )}
                  </Field>
                )}
              </div>
            </Section>
            <Columns>
              <ConfigSection
                title={t.systems.real}
                empty={t.systems.noReal}
                channel={draft}
                newest={newest}
                binding="real"
                manifest={manifest}
                environmentId={environment}
                value={draft.realConfig}
                onChange={(realConfig) => set({ realConfig })}
              />
              <ConfigSection
                title={hasSimulator ? t.systems.virtual : t.systems.virtualDb}
                empty={t.systems.noVirtual}
                channel={draft}
                newest={newest}
                binding="virtual"
                manifest={manifest}
                environmentId={environment}
                value={draft.virtualConfig}
                onChange={(virtualConfig) => set({ virtualConfig })}
              />
            </Columns>
            <p className="text-muted-foreground text-xs">{t.systems.variablesHint}</p>
          </PageBody>
        </TabPanel>
        <TabPanel value="behavior">
          <PageBody>
            <BehaviorForm
              value={draft.behavior}
              onChange={(behavior) => set({ behavior })}
              manifest={manifest}
              defs={defs}
            />
          </PageBody>
        </TabPanel>
        <TabPanel value="live" className="p-5">
          <Live channelIds={[saved.id]} />
        </TabPanel>
      </Tabs>
      <ConfirmRemove
        open={removing}
        onClose={() => setRemoving(false)}
        kind="channels"
        id={saved.id}
        name={saved.name}
      />
    </>
  );
}

const LOCAL = /^(127\.|localhost$|::1$|\{\{)/;

function ConfigSection({
  title,
  empty,
  channel,
  newest,
  binding,
  manifest,
  environmentId,
  value,
  onChange,
}: {
  title: string;
  empty: string;
  channel: Channel;
  /** The channel as it is once a password that was just typed has been stored. */
  newest: () => Promise<Channel>;
  binding: 'real' | 'virtual';
  manifest: AdapterManifest;
  environmentId: string | null;
  value: ConfigRecord | null;
  onChange: (v: ConfigRecord | null) => void;
}) {
  const { t } = useLocale();
  const errorText = useErrorText();
  const fields =
    binding === 'virtual' && manifest.simulator !== 'none' ? manifest.simulatorFields : manifest.clientFields;
  const test = useMutation({
    mutationFn: async () => call('channel.test', { channel: await newest(), binding, environmentId }),
    onError: (e) => toast('bad', errorText(e)),
  });
  if (!value)
    return (
      <Section
        panel
        title={title}
        action={
          <Button size="sm" onClick={() => onChange({})}>
            {t.systems.configure}
          </Button>
        }
      >
        <p className="text-muted-foreground text-sm">{empty}</p>
      </Section>
    );
  const host = value.host ?? fields.find((f) => f.key === 'host')?.default;
  return (
    <Section
      panel
      title={title}
      action={
        <div className="flex flex-wrap justify-end gap-1">
          <Button size="sm" variant="ghost" onClick={() => onChange(null)}>
            {t.systems.clearConfig}
          </Button>
          <Button size="sm" disabled={test.isPending} onClick={() => test.mutate()}>
            {test.isPending ? t.systems.testing : t.systems.test}
          </Button>
        </div>
      }
    >
      <ConfigForm fields={fields} value={value} onChange={onChange} owner={channel.name} />
      {binding === 'virtual' && manifest.simulator === 'server' && typeof host === 'string' && !LOCAL.test(host) && (
        <p className="text-warn text-xs">{t.systems.wideOpen}</p>
      )}
      {test.data && (
        <p role="status" className={test.data.ok ? 'text-ok text-sm' : 'text-bad text-sm'}>
          {test.data.ok ? `${t.systems.testOk} (${duration(test.data.durationMs)})` : test.data.message}
        </p>
      )}
    </Section>
  );
}

function BehaviorForm({
  value,
  onChange,
  manifest,
  defs,
}: {
  value: Channel['behavior'];
  onChange: (v: Channel['behavior']) => void;
  manifest: AdapterManifest;
  defs: Defs;
}) {
  const { t, lang } = useLocale();
  const s = t.systems;
  const operations = manifest.operations.filter((o) => o.actors.includes('system'));
  const operationSelect = (current: string, set: (v: string) => void) =>
    operations.length > 1 && (
      <Field label={t.form.operation}>
        {(id) => (
          <Select
            id={id}
            value={current || manifest.systemOperation}
            onChange={set}
            options={operations.map((o) => ({ value: o.name, label: o.label[lang] }))}
          />
        )}
      </Field>
    );
  const setRule = (i: number, changes: Partial<SimRule>) =>
    onChange({ ...value, rules: value.rules.with(i, { ...value.rules[i]!, ...changes }) });
  const setAction = (i: number, j: number, changes: Partial<RuleAction>) =>
    setRule(i, { actions: value.rules[i]!.actions.with(j, { ...value.rules[i]!.actions[j]!, ...changes }) });
  const move = (i: number, by: number) => {
    const rules = [...value.rules];
    const [r] = rules.splice(i, 1);
    rules.splice(i + by, 0, r!);
    onChange({ ...value, rules });
  };
  return (
    <>
      <Section
        panel
        title={s.rules}
        action={
          <Button
            size="sm"
            onClick={() =>
              onChange({
                ...value,
                rules: [
                  ...value.rules,
                  SimRule.parse({
                    id: newId(),
                    name: `${s.rules} ${value.rules.length + 1}`,
                    actions: [{ type: 'reply' }],
                  }),
                ],
              })
            }
          >
            <Plus />
            {s.addRule}
          </Button>
        }
      >
        <p className="text-muted-foreground text-xs">{s.rulesHelp}</p>
        {value.rules.map((r, i) => (
          <div key={r.id} className="grid content-start gap-3 rounded-md border bg-surface p-3">
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Input
                aria-label={t.common.name}
                value={r.name}
                maxLength={120}
                className="min-w-0 flex-[1_1_12rem] font-medium"
                onChange={(e) => setRule(i, { name: e.target.value })}
              />
              <Toggle label={t.common.enabled} checked={r.enabled} onChange={(enabled) => setRule(i, { enabled })} />
              <Button
                size="iconSm"
                variant="ghost"
                disabled={i === 0}
                aria-label={t.common.previous}
                onClick={() => move(i, -1)}
              >
                ↑
              </Button>
              <Button
                size="iconSm"
                variant="ghost"
                disabled={i === value.rules.length - 1}
                aria-label={t.common.next}
                onClick={() => move(i, 1)}
              >
                ↓
              </Button>
              <Button
                size="iconSm"
                variant="danger"
                aria-label={t.common.remove}
                onClick={() => onChange({ ...value, rules: value.rules.toSpliced(i, 1) })}
              >
                <Trash2 />
              </Button>
            </div>
            <div className="grid gap-3 @4xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
              <Field label={t.form.addressFilter}>
                {(id) => (
                  <Input
                    id={id}
                    className="font-mono text-xs"
                    value={r.address}
                    onChange={(e) => setRule(i, { address: e.target.value })}
                  />
                )}
              </Field>
              <Field label={s.when}>
                {() => (
                  <Conditions
                    value={r.when}
                    onChange={(when) => setRule(i, { when })}
                    placeholder="request.payload.orderNo"
                  />
                )}
              </Field>
            </div>
            {r.actions.map((a, j) => (
              <div key={j} className={cn(FIELDS, 'rounded-md bg-muted/60 p-2.5')}>
                <Field label={s.actions}>
                  {(id) => (
                    <Select
                      id={id}
                      value={a.type}
                      onChange={(type) => setAction(i, j, { type: type as 'reply' })}
                      options={(['reply', 'send', 'setState'] as const).map((v) => ({ value: v, label: s[v] }))}
                    />
                  )}
                </Field>
                <div className="flex items-end gap-2">
                  <Field label={s.delay} className="flex-1">
                    {(id) => (
                      <NumberInput
                        id={id}
                        max={600_000}
                        value={a.delayMs}
                        onChange={(delayMs) => setAction(i, j, { delayMs })}
                      />
                    )}
                  </Field>
                  <Button
                    size="icon"
                    variant="danger"
                    aria-label={t.common.remove}
                    onClick={() => setRule(i, { actions: r.actions.toSpliced(j, 1) })}
                  >
                    <Trash2 />
                  </Button>
                </div>
                {a.type === 'setState' ? (
                  <Field label={s.stateKey}>
                    {(id) => (
                      <Input
                        id={id}
                        value={a.stateKey}
                        onChange={(e) => setAction(i, j, { stateKey: e.target.value })}
                      />
                    )}
                  </Field>
                ) : (
                  <>
                    {a.type === 'reply' && manifest.reply === 'return' && (
                      <Field label={t.form.status}>
                        {(id) => (
                          <Input
                            id={id}
                            placeholder="200"
                            value={a.status}
                            onChange={(e) => setAction(i, j, { status: e.target.value })}
                          />
                        )}
                      </Field>
                    )}
                    {(a.type === 'send' || manifest.reply === 'send') && (
                      <>
                        {operationSelect(a.operation, (operation) => setAction(i, j, { operation }))}
                        <Field label={t.form.address}>
                          {(id) => (
                            <Input
                              id={id}
                              className="font-mono text-xs"
                              value={a.address}
                              onChange={(e) => setAction(i, j, { address: e.target.value })}
                            />
                          )}
                        </Field>
                      </>
                    )}
                    <Field label={s.useMapping}>
                      {(id) => (
                        <Select
                          id={id}
                          value={a.mappingId ?? ''}
                          onChange={(v) => setAction(i, j, { mappingId: v || null })}
                          options={[
                            { value: '', label: t.common.none },
                            ...defs.mappings.map((m) => ({ value: m.id, label: m.name })),
                          ]}
                        />
                      )}
                    </Field>
                  </>
                )}
                {!a.mappingId && (
                  <Field label={a.type === 'setState' ? t.common.value : t.form.payload} className="col-span-full">
                    {(id) => (
                      <Textarea
                        id={id}
                        value={a.payload}
                        onChange={(e) => setAction(i, j, { payload: e.target.value })}
                      />
                    )}
                  </Field>
                )}
                {a.type !== 'setState' && manifest.headers && (
                  <Field label={t.form.headers} className="col-span-full">
                    {() => <KeyValues value={a.headers} onChange={(headers) => setAction(i, j, { headers })} />}
                  </Field>
                )}
              </div>
            ))}
            <Button
              size="sm"
              variant="ghost"
              className="justify-self-start"
              onClick={() => setRule(i, { actions: [...r.actions, RuleAction.parse({ type: 'send' })] })}
            >
              <Plus />
              {s.addAction}
            </Button>
          </div>
        ))}
      </Section>
      <Columns>
        <Section
          panel
          title={s.generators}
          action={
            <Button
              size="sm"
              onClick={() =>
                onChange({
                  ...value,
                  generators: [
                    ...value.generators,
                    Generator.parse({
                      id: newId(),
                      name: `${s.generators} ${value.generators.length + 1}`,
                      intervalMs: 1000,
                    }),
                  ],
                })
              }
            >
              <Plus />
              {s.addGenerator}
            </Button>
          }
        >
          {value.generators.map((g, i) => {
            const set = (changes: Partial<Generator>) =>
              onChange({ ...value, generators: value.generators.with(i, { ...g, ...changes }) });
            return (
              <div key={g.id} className={cn(FIELDS, 'rounded-md border p-3')}>
                <Field label={t.common.name}>
                  {(id) => <Input id={id} value={g.name} onChange={(e) => set({ name: e.target.value })} />}
                </Field>
                <div className="flex items-end justify-between gap-2">
                  <Field label={s.interval}>
                    {(id) => (
                      <NumberInput
                        id={id}
                        min={10}
                        max={86_400_000}
                        value={g.intervalMs}
                        onChange={(intervalMs) => set({ intervalMs })}
                      />
                    )}
                  </Field>
                  <div className="pb-1.5">
                    <Toggle label={t.common.enabled} checked={g.enabled} onChange={(enabled) => set({ enabled })} />
                  </div>
                  <Button
                    size="icon"
                    variant="danger"
                    aria-label={t.common.remove}
                    onClick={() => onChange({ ...value, generators: value.generators.toSpliced(i, 1) })}
                  >
                    <Trash2 />
                  </Button>
                </div>
                {operationSelect(g.operation, (operation) => set({ operation }))}
                <Field label={t.form.address}>
                  {(id) => (
                    <Input
                      id={id}
                      className="font-mono text-xs"
                      value={g.address}
                      onChange={(e) => set({ address: e.target.value })}
                    />
                  )}
                </Field>
                <Field label={t.form.payload} className="col-span-full">
                  {(id) => <Textarea id={id} value={g.payload} onChange={(e) => set({ payload: e.target.value })} />}
                </Field>
              </div>
            );
          })}
        </Section>
        <Section panel title={s.state}>
          <KeyValues value={value.initialState} onChange={(initialState) => onChange({ ...value, initialState })} />
        </Section>
      </Columns>
    </>
  );
}

function Live({ channelIds, nameOf }: { channelIds: string[]; nameOf?: (channelId: string) => string }) {
  const { t } = useLocale();
  const { data = [] } = useQuery({
    queryKey: ['live'],
    queryFn: () => call('trace.live', null),
    refetchInterval: 1000,
  });
  const mine = data.filter((m) => channelIds.includes(m.channelId)).reverse();
  return mine.length === 0 ? (
    <p className="text-muted-foreground">{t.systems.liveEmpty}</p>
  ) : (
    <MessageList messages={mine.map((m, i) => ({ ...m, seq: mine.length - i }))} nameOf={nameOf} />
  );
}
