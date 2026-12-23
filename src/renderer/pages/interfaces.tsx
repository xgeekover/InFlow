import { useQuery } from '@tanstack/react-query';
import { Plus, Trash2, X } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { ConfigForm } from '@/components/config-form.tsx';
import { ConfirmRemove } from '@/components/confirm.tsx';
import { JsonView } from '@/components/json-view.tsx';
import { KeyValues } from '@/components/key-values.tsx';
import { DetailHeader, ListItem, MasterDetail } from '@/components/master-detail.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import { Badge, Columns, Empty, FIELDS, Field, PageBody, Section, TabPanel, Tabs } from '@/components/ui/misc.tsx';
import { NumberInput } from '@/components/ui/number.tsx';
import { Select } from '@/components/ui/select.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { type Defs, useDefinitions } from '@/lib/definitions.ts';
import { useDraft } from '@/lib/draft.ts';
import { useSave } from '@/lib/queries.ts';
import { fieldsFromSample } from '@/lib/sample-fields.ts';
import { leave } from '@/lib/store.ts';
import { newId } from '@/lib/utils.ts';
import type { PreviewResult } from '../../shared/ipc.ts';
import {
  FIELD_TYPES,
  InterfaceDef,
  Mapping,
  MappingRule,
  MessageSchema,
  SchemaField,
  TRANSFORMS,
} from '../../shared/model.ts';

type Kind = 'interfaces' | 'schemas' | 'mappings';

export function InterfacesPage() {
  const { t } = useLocale();
  const defs = useDefinitions();
  const save = useSave();
  const [kind, setKind] = useState<Kind>('interfaces');
  const [picked, setPicked] = useState<Partial<Record<Kind, string>>>({});
  const items: { id: string; name: string }[] = defs[kind];
  const current = items.find((i) => i.id === picked[kind]) ?? items[0];
  const select = (id: string) => leave(() => setPicked((p) => ({ ...p, [kind]: id })));
  const channel = defs.channels[0];

  const create = () =>
    leave(async () => {
      const base = { id: newId(), name: t.interfaces.create };
      const value =
        kind === 'schemas'
          ? MessageSchema.parse(base)
          : kind === 'mappings'
            ? Mapping.parse(base)
            : InterfaceDef.parse({
                ...base,
                sourceSystemId: defs.systems.find((s) => s.id !== channel!.systemId)?.id ?? channel!.systemId,
                targetSystemId: channel!.systemId,
                channelId: channel!.id,
                operation: defs.manifestOf(channel!.id)?.operations[0]?.name ?? '',
              });
      await save.mutateAsync({ kind, value, quiet: true });
      setPicked((p) => ({ ...p, [kind]: base.id }));
    });

  return (
    <Tabs
      value={kind}
      onChange={(k) => leave(() => setKind(k as Kind))}
      className="h-full"
      tabs={(['interfaces', 'schemas', 'mappings'] as const).map((k) => ({
        value: k,
        label: `${t.interfaces[k]} ${defs[k].length}`,
      }))}
    >
      <TabPanel value={kind} className="overflow-hidden">
        <MasterDetail
          title={t.interfaces[kind]}
          actions={
            <Button
              size="icon"
              variant="ghost"
              aria-label={t.interfaces.create}
              title={t.interfaces.create}
              disabled={kind === 'interfaces' && !channel}
              onClick={create}
            >
              <Plus />
            </Button>
          }
          list={
            items.length === 0 ? (
              <p className="p-3 text-muted-foreground text-sm">{t.common.empty}</p>
            ) : (
              items.map((i) => (
                <ListItem key={i.id} active={i.id === current?.id} onClick={() => select(i.id)}>
                  <span className="truncate">{i.name}</span>
                </ListItem>
              ))
            )
          }
        >
          {!current ? (
            <Empty>{t.interfaces.choose}</Empty>
          ) : kind === 'schemas' ? (
            <SchemaForm key={current.id} saved={current as MessageSchema} />
          ) : kind === 'mappings' ? (
            <MappingForm key={current.id} saved={current as Mapping} defs={defs} />
          ) : (
            <InterfaceForm key={current.id} saved={current as InterfaceDef} defs={defs} />
          )}
        </MasterDetail>
      </TabPanel>
    </Tabs>
  );
}

function Frame<T extends { id: string; name: string }>({
  kind,
  saved,
  draft,
  dirty,
  children,
}: {
  kind: Kind;
  saved: T;
  draft: T;
  dirty: boolean;
  children: ReactNode;
}) {
  const { t } = useLocale();
  const save = useSave();
  const [removing, setRemoving] = useState(false);
  return (
    <>
      <DetailHeader title={saved.name} dirty={dirty} unsavedLabel={t.common.unsaved}>
        <Button size="icon" variant="danger" aria-label={t.common.remove} onClick={() => setRemoving(true)}>
          <Trash2 />
        </Button>
        <Button
          variant="primary"
          disabled={!dirty || !draft.name.trim()}
          onClick={() => save.mutate({ kind, value: draft })}
        >
          {t.common.save}
        </Button>
      </DetailHeader>
      <PageBody>{children}</PageBody>
      <ConfirmRemove open={removing} onClose={() => setRemoving(false)} kind={kind} id={saved.id} name={saved.name} />
    </>
  );
}

function InterfaceForm({ saved, defs }: { saved: InterfaceDef; defs: Defs }) {
  const { t, lang } = useLocale();
  const i = t.interfaces;
  const { draft, setDraft, dirty } = useDraft(saved);
  if (!draft) return null;
  const set = (c: Partial<InterfaceDef>) => setDraft({ ...draft, ...c });
  const manifest = defs.manifestOf(draft.channelId);
  const op = manifest?.operations.find((o) => o.name === draft.operation);
  const systems = defs.systems.map((s) => ({ value: s.id, label: s.name }));
  const schemas = [{ value: '', label: t.common.none }, ...defs.schemas.map((s) => ({ value: s.id, label: s.name }))];
  return (
    <Frame kind="interfaces" saved={saved} draft={draft} dirty={dirty}>
      <Section panel title={t.common.basics}>
        <div className={FIELDS}>
          <Field label={t.common.name}>
            {(id) => (
              <Input id={id} value={draft.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} />
            )}
          </Field>
          <Field label={t.common.description}>
            {(id) => (
              <Input
                id={id}
                value={draft.description}
                maxLength={2000}
                onChange={(e) => set({ description: e.target.value })}
              />
            )}
          </Field>
          <Field label={i.source}>
            {(id) => (
              <Select
                id={id}
                value={draft.sourceSystemId}
                onChange={(sourceSystemId) => set({ sourceSystemId })}
                options={systems}
              />
            )}
          </Field>
          <Field label={i.target}>
            {(id) => (
              <Select
                id={id}
                value={draft.targetSystemId}
                onChange={(targetSystemId) => set({ targetSystemId })}
                options={systems}
              />
            )}
          </Field>
          <Field label={t.form.channel}>
            {(id) => (
              <Select
                id={id}
                value={draft.channelId}
                onChange={(channelId) => {
                  const next = defs.manifestOf(channelId);
                  set({
                    channelId,
                    ...(next === manifest
                      ? {}
                      : { operation: next?.operations[0]?.name ?? '', params: {}, address: '' }),
                  });
                }}
                options={defs.channelOptions}
              />
            )}
          </Field>
          {manifest && (
            <Field label={t.form.operation}>
              {(id) => (
                <Select
                  id={id}
                  value={draft.operation}
                  onChange={(operation) => set({ operation })}
                  options={manifest.operations.map((o) => ({ value: o.name, label: o.label[lang] }))}
                />
              )}
            </Field>
          )}
          {op?.addressLabel && (
            <Field label={op.addressLabel[lang]}>
              {(id) => (
                <Input
                  id={id}
                  className="font-mono text-xs"
                  placeholder={op.addressPlaceholder}
                  value={draft.address}
                  onChange={(e) => set({ address: e.target.value })}
                />
              )}
            </Field>
          )}
          {op && op.params.length > 0 && (
            <div className={op.params.length > 1 ? 'col-span-full' : undefined}>
              <ConfigForm
                fields={op.params}
                value={draft.params}
                onChange={(params) => set({ params })}
                owner={draft.name}
              />
            </div>
          )}
          <Field label={i.requestSchema}>
            {(id) => (
              <Select
                id={id}
                value={draft.requestSchemaId ?? ''}
                onChange={(v) =>
                  set({
                    requestSchemaId: v || null,
                    ...(v && !draft.payload ? { payload: defs.schemas.find((s) => s.id === v)?.sample ?? '' } : {}),
                  })
                }
                options={schemas}
              />
            )}
          </Field>
          <Field label={i.responseSchema}>
            {(id) => (
              <Select
                id={id}
                value={draft.responseSchemaId ?? ''}
                onChange={(v) => set({ responseSchemaId: v || null })}
                options={schemas}
              />
            )}
          </Field>
        </div>
      </Section>
      {(op?.hasPayload || manifest?.headers) && (
        <Columns className={op?.hasPayload && manifest?.headers ? undefined : '@4xl:grid-cols-[minmax(0,1fr)]'}>
          {op?.hasPayload && (
            <Section panel title={t.form.payload}>
              <Textarea
                aria-label={t.form.payload}
                rows={12}
                value={draft.payload}
                onChange={(e) => set({ payload: e.target.value })}
              />
              <p className="text-muted-foreground text-xs">{t.form.payloadHint}</p>
            </Section>
          )}
          {manifest?.headers && (
            <Section panel title={t.form.headers}>
              <KeyValues value={draft.headers} onChange={(headers) => set({ headers })} />
            </Section>
          )}
        </Columns>
      )}
    </Frame>
  );
}

function SchemaForm({ saved }: { saved: MessageSchema }) {
  const { t } = useLocale();
  const i = t.interfaces;
  const { draft, setDraft, dirty } = useDraft(saved);
  const { data: preview } = useQuery({
    queryKey: ['schema-preview', draft],
    queryFn: () => call('schema.preview', { schema: draft!, input: draft!.sample }),
    enabled: draft !== null && draft.sample.trim() !== '' && draft.name.trim() !== '',
    placeholderData: (p) => p,
    gcTime: 0,
  });
  if (!draft) return null;
  const set = (c: Partial<MessageSchema>) => setDraft({ ...draft, ...c });
  const setField = (at: number, c: Partial<SchemaField>) =>
    set({ fields: draft.fields.with(at, { ...draft.fields[at]!, ...c }) });
  const fixed = draft.format === 'fixed';
  const inferred = fieldsFromSample(draft.sample);
  return (
    <Frame kind="schemas" saved={saved} draft={draft} dirty={dirty}>
      <Section panel title={t.common.basics}>
        <div className={FIELDS}>
          <Field label={t.common.name}>
            {(id) => (
              <Input id={id} value={draft.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} />
            )}
          </Field>
          <Field label={i.format}>
            {(id) => (
              <Select
                id={id}
                value={draft.format}
                onChange={(format) => set({ format: format as 'json' })}
                options={(['json', 'fixed', 'delimited', 'text'] as const).map((f) => ({ value: f, label: i[f] }))}
              />
            )}
          </Field>
          {draft.format === 'delimited' && (
            <Field label={i.delimiter}>
              {(id) => (
                <Input
                  id={id}
                  className="font-mono"
                  value={draft.delimiter}
                  maxLength={5}
                  onChange={(e) => set({ delimiter: e.target.value })}
                />
              )}
            </Field>
          )}
        </div>
      </Section>
      <Section
        panel
        title={`${i.fields} ${draft.fields.length}`}
        action={
          <div className="flex gap-1">
            {inferred && (
              <Button size="sm" variant="ghost" onClick={() => set({ fields: inferred })}>
                {i.fromSample}
              </Button>
            )}
            <Button
              size="sm"
              onClick={() =>
                set({
                  fields: [
                    ...draft.fields,
                    SchemaField.parse({
                      path: `field${draft.fields.length + 1}`,
                      type: 'string',
                      length: fixed ? 10 : null,
                    }),
                  ],
                })
              }
            >
              <Plus />
              {i.addField}
            </Button>
          </div>
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[46rem] text-sm">
            <thead className="text-left text-muted-foreground text-xs">
              <tr>
                {[
                  i.path,
                  i.type,
                  i.required,
                  i.length,
                  i.min,
                  i.max,
                  i.enumValues,
                  i.pattern,
                  t.common.description,
                  '',
                ].map((h, at) => (
                  <th key={at} className="px-1 pb-1 font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {draft.fields.map((f, at) => (
                <tr key={at} className="[&>td]:p-1">
                  <td className="w-44">
                    <Input
                      aria-label={i.path}
                      className="font-mono text-xs"
                      value={f.path}
                      onChange={(e) => setField(at, { path: e.target.value })}
                    />
                  </td>
                  <td className="w-26">
                    <Select
                      aria-label={i.type}
                      value={f.type}
                      onChange={(type) => setField(at, { type: type as 'string' })}
                      options={FIELD_TYPES.map((x) => ({ value: x, label: x }))}
                    />
                  </td>
                  <td className="text-center">
                    <input
                      type="checkbox"
                      aria-label={i.required}
                      checked={f.required}
                      onChange={(e) => setField(at, { required: e.target.checked })}
                      className="size-4 accent-(--primary)"
                    />
                  </td>
                  <td className="w-18">
                    <NumberInput
                      aria-label={i.length}
                      min={1}
                      max={100_000}
                      value={f.length}
                      nullable={() => setField(at, { length: null })}
                      onChange={(length) => setField(at, { length })}
                    />
                  </td>
                  <td className="w-18">
                    <NumberInput
                      aria-label={i.min}
                      integer={false}
                      min={-Number.MAX_VALUE}
                      max={Number.MAX_VALUE}
                      value={f.min}
                      nullable={() => setField(at, { min: null })}
                      onChange={(min) => setField(at, { min })}
                    />
                  </td>
                  <td className="w-18">
                    <NumberInput
                      aria-label={i.max}
                      integer={false}
                      min={-Number.MAX_VALUE}
                      max={Number.MAX_VALUE}
                      value={f.max}
                      nullable={() => setField(at, { max: null })}
                      onChange={(max) => setField(at, { max })}
                    />
                  </td>
                  <td>
                    <Input
                      aria-label={i.enumValues}
                      // Uncontrolled while typing, so a comma can be typed; a new key follows undone or moved rows.
                      key={f.enumValues.join(',')}
                      defaultValue={f.enumValues.join(',')}
                      onBlur={(e) =>
                        setField(at, {
                          enumValues: e.target.value
                            .split(',')
                            .map((v) => v.trim())
                            .filter(Boolean),
                        })
                      }
                    />
                  </td>
                  <td>
                    <Input
                      aria-label={i.pattern}
                      className="font-mono text-xs"
                      value={f.pattern}
                      onChange={(e) => setField(at, { pattern: e.target.value })}
                    />
                  </td>
                  <td>
                    <Input
                      aria-label={t.common.description}
                      value={f.description}
                      onChange={(e) => setField(at, { description: e.target.value })}
                    />
                  </td>
                  <td>
                    <Button
                      size="iconSm"
                      variant="ghost"
                      aria-label={t.common.remove}
                      onClick={() => set({ fields: draft.fields.toSpliced(at, 1) })}
                    >
                      <X />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
      <Columns>
        <Section panel title={i.sample}>
          <Textarea
            aria-label={i.sample}
            rows={12}
            value={draft.sample}
            onChange={(e) => set({ sample: e.target.value })}
          />
        </Section>
        <Preview result={draft.sample.trim() ? preview : undefined} />
      </Columns>
    </Frame>
  );
}

function Preview({ result }: { result: PreviewResult | undefined }) {
  const { t } = useLocale();
  return (
    <Section
      panel
      title={t.interfaces.preview}
      action={
        result && (
          <Badge tone={result.problems.length > 0 ? 'bad' : 'ok'}>
            {result.problems.length > 0 ? `${t.interfaces.problems} ${result.problems.length}` : t.interfaces.ok}
          </Badge>
        )
      }
    >
      <div className="grid gap-2" data-testid="preview">
        {result?.output && <JsonView value={result.output} />}
        {result && result.problems.length > 0 && (
          <ul className="grid gap-1 text-bad text-xs">
            {result.problems.slice(0, 20).map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

function MappingForm({ saved, defs }: { saved: Mapping; defs: Defs }) {
  const { t } = useLocale();
  const i = t.interfaces;
  const { draft, setDraft, dirty } = useDraft(saved);
  const source = defs.schemas.find((s) => s.id === draft?.sourceSchemaId);
  const target = defs.schemas.find((s) => s.id === draft?.targetSchemaId);
  const [typed, setTyped] = useState<string | null>(null);
  const input = typed ?? source?.sample ?? '';
  const complete = draft !== null && draft.name.trim() !== '' && draft.rules.every((r) => r.target.trim() !== '');
  const { data: preview } = useQuery({
    queryKey: ['mapping-preview', draft, input],
    queryFn: () => call('mapping.preview', { mapping: draft!, input }),
    enabled: complete && input.trim() !== '',
    placeholderData: (p) => p,
    gcTime: 0,
  });
  if (!draft) return null;
  const set = (c: Partial<Mapping>) => setDraft({ ...draft, ...c });
  const setRule = (at: number, c: Partial<MappingRule>) =>
    set({ rules: draft.rules.with(at, { ...draft.rules[at]!, ...c }) });
  const schemas = [{ value: '', label: t.common.none }, ...defs.schemas.map((s) => ({ value: s.id, label: s.name }))];
  const plain = (p: string) =>
    p
      .split('.')
      .at(-1)!
      .replace(/[^a-z0-9가-힣]/gi, '')
      .toLowerCase();
  const autoMap = () => {
    const have = new Set(draft.rules.map((r) => r.target));
    const added = (target?.fields ?? []).flatMap((f) => {
      const match =
        source?.fields.find((x) => x.path === f.path) ?? source?.fields.find((x) => plain(x.path) === plain(f.path));
      return match && !have.has(f.path) ? [MappingRule.parse({ target: f.path, source: match.path })] : [];
    });
    set({ rules: [...draft.rules, ...added] });
  };
  return (
    <Frame kind="mappings" saved={saved} draft={draft} dirty={dirty}>
      <Section panel title={t.common.basics}>
        <div className={FIELDS}>
          <Field label={t.common.name}>
            {(id) => (
              <Input id={id} value={draft.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} />
            )}
          </Field>
          <Field label={t.form.from}>
            {(id) => (
              <Select
                id={id}
                value={draft.sourceSchemaId ?? ''}
                onChange={(v) => set({ sourceSchemaId: v || null })}
                options={schemas}
              />
            )}
          </Field>
          <Field label={t.form.to}>
            {(id) => (
              <Select
                id={id}
                value={draft.targetSchemaId ?? ''}
                onChange={(v) => set({ targetSchemaId: v || null })}
                options={schemas}
              />
            )}
          </Field>
        </div>
      </Section>
      <Section
        panel
        title={i.rules}
        action={
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" disabled={!source || !target} onClick={autoMap}>
              {i.autoMap}
            </Button>
            <Button
              size="sm"
              onClick={() =>
                set({ rules: [...draft.rules, MappingRule.parse({ target: `field${draft.rules.length + 1}` })] })
              }
            >
              <Plus />
              {i.addRule}
            </Button>
          </div>
        }
      >
        <datalist id="source-paths">
          {source?.fields.map((f) => (
            <option key={f.path} value={f.path} />
          ))}
        </datalist>
        <datalist id="target-paths">
          {target?.fields.map((f) => (
            <option key={f.path} value={f.path} />
          ))}
        </datalist>
        <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)_auto] gap-1.5">
          <span className="text-muted-foreground text-xs">{i.sourcePath}</span>
          <span className="text-muted-foreground text-xs">{i.transform}</span>
          <span className="text-muted-foreground text-xs">{i.arg}</span>
          <span className="text-muted-foreground text-xs">{i.targetPath}</span>
          <span />
          {draft.rules.map((r, at) => (
            <div key={at} className="contents">
              <Input
                aria-label={i.sourcePath}
                list="source-paths"
                className="font-mono text-xs"
                value={r.source}
                onChange={(e) => setRule(at, { source: e.target.value })}
              />
              <Select
                aria-label={i.transform}
                value={r.transform}
                onChange={(v) => setRule(at, { transform: v as 'none' })}
                options={TRANSFORMS.map((x) => ({ value: x, label: t.transform[x] }))}
              />
              <Input
                aria-label={i.arg}
                className="font-mono text-xs"
                disabled={!['padStart', 'padEnd', 'date', 'lookup', 'default'].includes(r.transform)}
                value={r.arg}
                onChange={(e) => setRule(at, { arg: e.target.value })}
              />
              <Input
                aria-label={i.targetPath}
                list="target-paths"
                className="font-mono text-xs"
                value={r.target}
                onChange={(e) => setRule(at, { target: e.target.value })}
              />
              <Button
                size="icon"
                variant="ghost"
                aria-label={t.common.remove}
                onClick={() => set({ rules: draft.rules.toSpliced(at, 1) })}
              >
                <X />
              </Button>
            </div>
          ))}
        </div>
      </Section>
      <Columns>
        <Section panel title={i.sample}>
          <Textarea aria-label={i.sample} rows={12} value={input} onChange={(e) => setTyped(e.target.value)} />
        </Section>
        <Preview result={input.trim() && complete ? preview : undefined} />
      </Columns>
    </Frame>
  );
}
