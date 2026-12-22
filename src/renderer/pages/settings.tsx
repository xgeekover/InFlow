import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { SecretInput } from '@/components/config-form.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Field, Section, Toggle } from '@/components/ui/misc.tsx';
import { Select } from '@/components/ui/select.tsx';
import { useInstallSample } from '@/components/welcome.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { useErrorText, useSettings } from '@/lib/queries.ts';
import { toast } from '@/lib/store.ts';
import type { AiSettings, Settings } from '../../shared/ipc.ts';

export function SettingsPage() {
  const { t } = useLocale();
  const s = t.settings;
  const settings = useSettings();
  const client = useQueryClient();
  const errorText = useErrorText();
  const install = useInstallSample();
  const { data: secret } = useQuery({ queryKey: ['secret-status'], queryFn: () => call('secret.status', null) });
  if (!settings) return null;
  const set = async (changes: Partial<Settings>) => {
    try {
      client.setQueryData(['settings'], await call('settings.set', changes));
    } catch (e) {
      toast('bad', errorText(e));
    }
  };
  return (
    <div className="h-full overflow-auto">
      <div className="grid max-w-2xl gap-6 p-6">
        <h2 className="font-semibold text-lg">{s.title}</h2>
        <div className="grid grid-cols-2 gap-4">
          <Field label={s.language}>
            {(id) => (
              <Select
                id={id}
                value={settings.language}
                onChange={(v) => void set({ language: v as 'ko' })}
                options={[
                  { value: 'ko', label: '한국어' },
                  { value: 'en', label: 'English' },
                ]}
              />
            )}
          </Field>
          <Field label={s.theme}>
            {(id) => (
              <Select
                id={id}
                value={settings.theme}
                onChange={(v) => void set({ theme: v as 'system' })}
                options={(['system', 'light', 'dark'] as const).map((v) => ({ value: v, label: s[v] }))}
              />
            )}
          </Field>
        </div>
        <Section title={s.security}>
          <p className={secret?.protection === 'memory' ? 'text-sm text-warn' : 'text-sm'}>
            {secret?.protection === 'memory' ? s.securityMemory : s.securityOs}{' '}
            {secret && <span className="font-mono text-muted-foreground text-xs">({secret.backend})</span>}
          </p>
        </Section>
        <Section
          title={s.ai}
          action={
            <Toggle
              label={t.common.enabled}
              checked={settings.ai.enabled}
              onChange={(enabled) => void set({ ai: { ...settings.ai, enabled } })}
            />
          }
        >
          <p className="text-muted-foreground text-sm">{s.aiHelp}</p>
          {settings.ai.enabled && (
            <AiForm key={settings.ai.provider} value={settings.ai} onChange={(ai) => set({ ai })} />
          )}
        </Section>
        <Section title={s.sample}>
          <p className="text-muted-foreground text-sm">{s.sampleHelp}</p>
          <Button className="justify-self-start" onClick={() => void install()}>
            {s.sampleInstall}
          </Button>
        </Section>
      </div>
    </div>
  );
}

function AiForm({ value, onChange }: { value: AiSettings; onChange: (v: AiSettings) => Promise<void> }) {
  const { t } = useLocale();
  const s = t.settings;
  const errorText = useErrorText();
  const [baseUrl, setBaseUrl] = useState(value.baseUrl);
  const [model, setModel] = useState(value.model);
  const models = useMutation({
    mutationFn: () => call('ai.models', null),
    onError: (e) => toast('bad', errorText(e)),
    onSuccess: (list) => toast('ok', `${s.modelsFound} ${list.length}`),
  });
  return (
    <div className="grid grid-cols-2 gap-4">
      {/* A key belongs to one service, so changing the service or its address drops it. */}
      <Field label={s.provider}>
        {(id) => (
          <Select
            id={id}
            value={value.provider}
            onChange={(v) =>
              void onChange({ ...value, provider: v as 'anthropic', baseUrl: '', model: '', secretId: null })
            }
            options={[
              { value: 'anthropic', label: s.anthropic },
              { value: 'openai-compatible', label: s.compatible },
            ]}
          />
        )}
      </Field>
      <Field label={s.baseUrl} hint={value.provider === 'anthropic' ? s.baseUrlHint : undefined}>
        {(id) => (
          <Input
            id={id}
            value={baseUrl}
            maxLength={500}
            placeholder={value.provider === 'anthropic' ? 'https://api.anthropic.com' : 'http://localhost:11434/v1'}
            onChange={(e) => setBaseUrl(e.target.value)}
            onBlur={() =>
              baseUrl.trim() !== value.baseUrl && void onChange({ ...value, baseUrl: baseUrl.trim(), secretId: null })
            }
          />
        )}
      </Field>
      <Field label={s.apiKey}>
        {(id) => (
          <SecretInput
            id={id}
            label="AI"
            value={value.secretId ? { $secret: value.secretId } : null}
            onChange={(v) => void onChange({ ...value, secretId: v?.$secret ?? null })}
          />
        )}
      </Field>
      <Field label={s.model}>
        {(id) => (
          <div className="flex gap-1.5">
            <Input
              id={id}
              list="ai-models"
              value={model}
              maxLength={100}
              onChange={(e) => setModel(e.target.value)}
              onBlur={() => model.trim() !== value.model && void onChange({ ...value, model: model.trim() })}
            />
            <datalist id="ai-models">
              {models.data?.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
            <Button disabled={models.isPending} onClick={() => models.mutate()}>
              {s.modelsLoad}
            </Button>
          </div>
        )}
      </Field>
      <div className="col-span-2 grid gap-1">
        <Toggle
          label={s.sendPayloads}
          checked={value.sendPayloads}
          onChange={(sendPayloads) => void onChange({ ...value, sendPayloads })}
        />
        <p className="text-muted-foreground text-xs">{s.sendPayloadsHelp}</p>
      </div>
    </div>
  );
}
