import { ConfigForm } from '@/components/config-form.tsx';
import { KeyValues } from '@/components/key-values.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import { Field, PAIRS, Section } from '@/components/ui/misc.tsx';

import { NumberInput } from '@/components/ui/number.tsx';
import { Select } from '@/components/ui/select.tsx';
import { useLocale } from '@/i18n/index.tsx';
import type { Defs } from '@/lib/definitions.ts';
import type { ConfigRecord } from '../../../shared/model.ts';
import { FAULT_KINDS, FaultSpec } from '../../../shared/model.ts';
import { UNSET } from './editor.ts';

/** Changes some values of the node that is being edited. */
export type SetData = (changes: Record<string, unknown>) => void;

export function TextField({
  label,
  value,
  onChange,
  hint,
  placeholder,
  maxLength,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  hint?: string;
  placeholder?: string;
  maxLength?: number;
}) {
  return (
    <Field label={label} hint={hint}>
      {(id) => (
        <Input
          id={id}
          className="font-mono text-xs"
          value={value}
          placeholder={placeholder}
          maxLength={maxLength}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </Field>
  );
}
export function NumberField({
  label,
  ...rest
}: { label: string } & Omit<React.ComponentProps<typeof NumberInput>, 'id'>) {
  return <Field label={label}>{(id) => <NumberInput id={id} {...rest} />}</Field>;
}
export function PickField({
  label,
  value,
  options,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <Field label={label}>
      {(id) => (
        <Select
          id={id}
          value={value === UNSET ? '' : value}
          placeholder={placeholder}
          onChange={onChange}
          options={options}
        />
      )}
    </Field>
  );
}

export function ChannelField({
  label,
  value,
  defs,
  onChange,
}: {
  label: string;
  value: string;
  defs: Defs;
  onChange: (v: string) => void;
}) {
  const { t } = useLocale();
  return (
    <PickField
      label={label}
      value={value}
      placeholder={t.form.chooseChannel}
      onChange={onChange}
      options={defs.channelOptions}
    />
  );
}
export function SaveAs({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t } = useLocale();
  return <TextField label={t.form.saveAs} value={value} maxLength={60} placeholder="order" onChange={onChange} />;
}

/** Placeholders stand for a value inside or outside quotes, so a digit fits both. */
export function looksLikeJson(text: string): boolean {
  if (text.trim() === '') return true;
  try {
    JSON.parse(text.replace(/\{\{[^{}]*\}\}/g, '0'));
    return true;
  } catch {
    return false;
  }
}

/** What is sent to a channel and how: used by steps, outputs of streams, lines and load tests. */
export function OperationFields({
  value: d,
  defs,
  actor = 'peer',
  set,
  owner,
  payloadHint,
}: {
  value: {
    channelId: string;
    operation: string;
    address: string;
    params: ConfigRecord;
    headers: Record<string, string>;
    payload: string;
  };
  defs: Defs;
  actor?: 'peer' | 'system';
  set: SetData;
  owner: string;
  payloadHint?: string;
}) {
  const { t, lang } = useLocale();
  const f = t.form;
  const manifest = defs.manifestOf(d.channelId);
  const operations = manifest?.operations.filter((o) => o.actors.includes(actor)) ?? [];
  const op = operations.find((o) => o.name === d.operation);
  return (
    <>
      {operations.length > 0 && (
        <PickField
          label={f.operation}
          value={op ? d.operation : ''}
          onChange={(operation) => set({ operation })}
          options={operations.map((o) => ({ value: o.name, label: o.label[lang] }))}
        />
      )}
      {op?.addressLabel && (
        <TextField
          label={op.addressLabel[lang]}
          value={d.address}
          placeholder={op.addressPlaceholder}
          onChange={(address) => set({ address })}
        />
      )}
      {op && op.params.length > 0 && (
        <div className={op.params.length > 1 ? 'col-span-full' : undefined}>
          <ConfigForm fields={op.params} value={d.params} onChange={(params) => set({ params })} owner={owner} />
        </div>
      )}
      {op?.hasPayload && (
        <Field
          className="col-span-full"
          label={f.payload}
          hint={payloadHint ?? f.payloadHint}
          error={
            defs.channel(d.channelId)?.codec.format === 'json' && !looksLikeJson(d.payload) ? f.invalidJson : undefined
          }
        >
          {(id) => <Textarea id={id} rows={7} value={d.payload} onChange={(e) => set({ payload: e.target.value })} />}
        </Field>
      )}
      {manifest?.headers && (
        <Section title={f.headers} className="col-span-full">
          <KeyValues value={d.headers} onChange={(headers) => set({ headers })} />
        </Section>
      )}
    </>
  );
}
/** The first operation of a channel, for when another channel is chosen. */
export const firstOperation = (defs: Defs, channelId: string, actor: 'peer' | 'system' = 'peer') =>
  defs.manifestOf(channelId)?.operations.find((o) => o.actors.includes(actor))?.name ?? UNSET;

export function FaultFields({ value, onChange }: { value: FaultSpec | null; onChange: (v: FaultSpec) => void }) {
  const { t } = useLocale();
  const f = t.form;
  const s = value ?? FaultSpec.parse({ kind: 'delay' });
  const spec = (changes: Partial<FaultSpec>) => onChange({ ...s, ...changes });
  return (
    <div className={PAIRS}>
      <PickField
        label={f.faultKind}
        value={s.kind}
        onChange={(kind) => spec({ kind: kind as FaultSpec['kind'] })}
        options={FAULT_KINDS.map((k) => ({ value: k, label: t.fault[k] }))}
      />
      {s.kind !== 'disconnect' && (
        <PickField
          label={f.direction}
          value={s.direction}
          onChange={(direction) => spec({ direction: direction as 'in' })}
          options={[
            { value: 'both', label: f.dirBoth },
            { value: 'in', label: f.dirIn },
            { value: 'out', label: f.dirOut },
          ]}
        />
      )}
      {(s.kind === 'delay' || s.kind === 'disconnect') && (
        <NumberField label={f.ms} max={600_000} value={s.ms} onChange={(ms) => spec({ ms })} />
      )}
      {s.kind === 'delay' && (
        <NumberField label={f.jitter} max={600_000} value={s.jitterMs} onChange={(jitterMs) => spec({ jitterMs })} />
      )}
      {s.kind === 'duplicate' && (
        <NumberField label={f.copies} min={1} max={100} value={s.copies} onChange={(copies) => spec({ copies })} />
      )}
      {s.kind === 'error' && (
        <TextField label={f.status} value={s.status} maxLength={20} onChange={(status) => spec({ status })} />
      )}
      {s.kind === 'corrupt' && (
        <>
          <PickField
            label={f.corruptMode}
            value={s.corruptMode}
            onChange={(m) => spec({ corruptMode: m as 'field' })}
            options={(['garble', 'truncate', 'field'] as const).map((m) => ({ value: m, label: t.fault[m] }))}
          />
          {s.corruptMode === 'field' && (
            <>
              <TextField label={f.field} value={s.field} onChange={(field) => spec({ field })} />
              <TextField label={f.newValue} value={s.value} onChange={(v) => spec({ value: v })} />
            </>
          )}
        </>
      )}
      {s.kind !== 'disconnect' && (
        <>
          <NumberField
            label={f.probability}
            integer={false}
            max={1}
            value={s.probability}
            onChange={(probability) => spec({ probability })}
          />
          <NumberField label={f.limit} value={s.limit} onChange={(limit) => spec({ limit })} />
        </>
      )}
    </div>
  );
}
