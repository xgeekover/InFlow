import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { useErrorText } from '@/lib/queries.ts';
import { toast } from '@/lib/store.ts';
import { cn } from '@/lib/utils.ts';
import type { FieldDef } from '../../core/port.ts';
import type { ConfigRecord } from '../../shared/model.ts';
import { Input, Textarea } from './ui/input.tsx';
import { Field, Toggle } from './ui/misc.tsx';
import { Select } from './ui/select.tsx';

/** Draws the settings an adapter describes. A new protocol needs no new screen. */
export function ConfigForm({
  fields,
  value,
  onChange,
  owner,
}: {
  fields: FieldDef[];
  value: ConfigRecord;
  onChange: (v: ConfigRecord) => void;
  owner: string;
}) {
  const { lang } = useLocale();
  const set = (key: string, v: ConfigRecord[string]) => onChange({ ...value, [key]: v });
  return (
    <div className="grid grid-cols-2 gap-3">
      {fields.map((f) => {
        const label = f.label[lang];
        const current = value[f.key];
        const shown = current ?? f.default ?? '';
        if (f.type === 'boolean')
          return (
            <div key={f.key} className="flex items-end pb-1.5">
              <Toggle label={label} checked={shown === true || shown === 'true'} onChange={(v) => set(f.key, v)} />
            </div>
          );
        return (
          <Field
            key={f.key}
            label={`${label}${f.required ? ' *' : ''}`}
            className={cn(f.type === 'text' && 'col-span-2')}
          >
            {(id) =>
              f.type === 'secret' ? (
                <SecretInput id={id} label={`${owner} ${f.key}`} value={current} onChange={(v) => set(f.key, v)} />
              ) : f.type === 'select' ? (
                <Select
                  id={id}
                  value={String(shown)}
                  onChange={(v) => set(f.key, v)}
                  options={[
                    ...(f.default === undefined ? [{ value: '', label: '—' }] : []),
                    ...(f.options ?? []).map((o) => ({ value: o, label: o })),
                  ]}
                />
              ) : f.type === 'text' ? (
                <Textarea
                  id={id}
                  value={String(shown)}
                  placeholder={f.placeholder}
                  onChange={(e) => set(f.key, e.target.value)}
                />
              ) : (
                // A template such as {{env.PORT}} is allowed in numbers too, so this stays a text box.
                <Input
                  id={id}
                  inputMode={f.type === 'number' ? 'numeric' : undefined}
                  value={String(shown)}
                  placeholder={f.placeholder}
                  onChange={(e) => set(f.key, e.target.value === '' && f.default === undefined ? null : e.target.value)}
                />
              )
            }
          </Field>
        );
      })}
    </div>
  );
}

let storing: Promise<void> = Promise.resolve();
/** Leaving the password box by clicking Save or Test starts storing it; those have to wait for that. */
export const secretsStored = () => storing;

/** The value goes straight to the vault; the form only ever holds a reference to it. */
export function SecretInput({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: unknown;
  onChange: (v: { $secret: string } | null) => void;
}) {
  const { t } = useLocale();
  const errorText = useErrorText();
  const [text, setText] = useState('');
  const { data: status } = useQuery({ queryKey: ['secret-status'], queryFn: () => call('secret.status', null) });
  const saved = value !== null && typeof value === 'object' ? (value as { $secret: string }).$secret : null;
  // The form may change while the password is being stored, and those changes must survive.
  const report = useRef(onChange);
  useEffect(() => {
    report.current = onChange;
  });
  const save = async () => {
    try {
      // Always a new reference, so an unsaved form cannot change what is stored for the saved one.
      const { id: ref } = await call('secret.save', { id: null, label, value: text });
      setText('');
      report.current({ $secret: ref });
    } catch (e) {
      toast('bad', errorText(e));
    }
  };
  const store = () => {
    if (text !== '') storing = save();
  };
  return (
    <>
      <Input
        id={id}
        type="password"
        autoComplete="off"
        value={text}
        placeholder={saved ? t.systems.secretSaved : t.systems.secretEmpty}
        onChange={(e) => setText(e.target.value)}
        onBlur={store}
        onKeyDown={(e) => e.key === 'Enter' && store()}
      />
      {status?.protection === 'memory' && saved && <p className="text-warn text-xs">{t.systems.secretMemory}</p>}
    </>
  );
}
