import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { SecretInput } from '@/components/config-form.tsx';
import { Confirm } from '@/components/confirm.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Columns, FIELDS, Field, PageBody, Section, Toggle } from '@/components/ui/misc.tsx';
import { NumberInput } from '@/components/ui/number.tsx';
import { Select } from '@/components/ui/select.tsx';
import { useInstallSample } from '@/components/welcome.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { useErrorText, useSettings } from '@/lib/queries.ts';
import { toast } from '@/lib/store.ts';
import type { AiSettings, Limits, PluginInfo, Settings } from '../../shared/ipc.ts';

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
  const chooseFiles = async () => {
    try {
      client.setQueryData(['settings'], await call('files.choose', null));
    } catch (e) {
      toast('bad', errorText(e));
    }
  };
  return (
    <div className="h-full overflow-auto">
      <PageBody>
        <h2 className="font-semibold text-lg">{s.title}</h2>
        <Columns className="@[100rem]:grid-cols-[repeat(3,minmax(0,1fr))]">
          <Section panel title={s.general}>
            <div className={FIELDS}>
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
                    onChange={(v) => void set({ theme: v as 'dark' })}
                    options={(['light', 'dark', 'system'] as const).map((v) => ({ value: v, label: s[v] }))}
                  />
                )}
              </Field>
            </div>
          </Section>
          <Section panel title={s.security}>
            <p className={secret?.protection === 'memory' ? 'text-sm text-warn' : 'text-sm'}>
              {secret?.protection === 'memory' ? s.securityMemory : s.securityOs}{' '}
              {secret && <span className="font-mono text-muted-foreground text-xs">({secret.backend})</span>}
            </p>
          </Section>
          <Section
            panel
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
          <Section panel title={s.files}>
            <p className="text-muted-foreground text-sm">{s.filesHelp}</p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="min-w-0 max-w-full truncate font-mono text-xs">
                {settings.filesRoot || s.filesDefault}
              </span>
              <Button onClick={() => void chooseFiles()}>{s.filesChoose}</Button>
            </div>
          </Section>
          <Section panel title={t.nav.groupRun}>
            <Toggle
              label={s.background}
              checked={settings.background}
              onChange={(background) => void set({ background })}
            />
            <p className="text-muted-foreground text-xs">{s.backgroundHelp}</p>
          </Section>
          <Section panel title={s.sample}>
            <p className="text-muted-foreground text-sm">{s.sampleHelp}</p>
            <Button className="justify-self-start" onClick={() => void install()}>
              {s.sampleInstall}
            </Button>
          </Section>
          <Plugins />
          <Section panel title={s.limits} className="@4xl:col-span-2">
            <p className="text-muted-foreground text-sm">{s.limitsHelp}</p>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] items-end gap-x-4 gap-y-3">
              {LIMITS.map(([key, min, max]) => (
                <Field key={key} label={s[key]}>
                  {(id) => (
                    <NumberInput
                      id={id}
                      min={min}
                      max={max}
                      value={settings.limits[key]}
                      onChange={(v) => void set({ limits: { ...settings.limits, [key]: v } })}
                    />
                  )}
                </Field>
              ))}
            </div>
          </Section>
        </Columns>
      </PageBody>
    </div>
  );
}

const LIMITS = [
  ['scenarioRuns', 1, 20],
  ['scenarioMemoryMb', 128, 16_384],
  ['workflowRuns', 1, 1000],
  ['workflowWorkers', 1, 16],
  ['workflowMemoryMb', 128, 16_384],
  ['pipelines', 1, 50],
  ['lines', 1, 50],
  ['keepRuns', 10, 1_000_000],
  ['metricsDays', 1, 365],
] as const satisfies readonly (readonly [keyof Limits, number, number])[];

function Plugins() {
  const { t } = useLocale();
  const p = t.plugins;
  const client = useQueryClient();
  const errorText = useErrorText();
  const [removing, setRemoving] = useState<PluginInfo | null>(null);
  const { data = [] } = useQuery({ queryKey: ['plugins'], queryFn: () => call('plugin.list', null) });
  const act = async (what: () => Promise<unknown>) => {
    try {
      await what();
      await client.invalidateQueries({ queryKey: ['plugins'] });
      await client.invalidateQueries({ queryKey: ['manifests'] });
    } catch (e) {
      toast('bad', errorText(e));
    }
  };
  return (
    <Section
      panel
      className="@4xl:col-span-2 @[100rem]:col-span-1"
      title={p.title}
      action={
        <Button
          size="sm"
          onClick={() =>
            void act(async () => {
              if (await call('plugin.install', null)) toast('ok', p.installed);
            })
          }
        >
          {p.install}
        </Button>
      }
    >
      <p className="text-muted-foreground text-sm">{p.help}</p>
      {data.length === 0 && <p className="text-muted-foreground text-sm">{p.empty}</p>}
      {data.map((x) => (
        <div key={x.name} className="flex flex-wrap items-start gap-3 rounded-md border p-3" data-testid="plugin">
          <div className="min-w-0 flex-[1_1_12rem] text-sm">
            <div className="font-medium">
              {x.label} <span className="font-mono font-normal text-muted-foreground text-xs">{x.version}</span>
            </div>
            <p className="text-muted-foreground text-xs">
              {[x.description, x.author, x.operations.join(', ')].filter(Boolean).join(' · ')}
            </p>
            {x.problem && <p className="text-bad text-xs">{x.problem}</p>}
          </div>
          <Toggle
            label={t.common.enabled}
            checked={x.enabled}
            onChange={(on) => void act(() => call('plugin.enable', { name: x.name, on }))}
          />
          <Button size="iconSm" variant="danger" aria-label={t.common.remove} onClick={() => setRemoving(x)}>
            <Trash2 />
          </Button>
        </div>
      ))}
      <Confirm
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={removing?.label ?? ''}
        text={p.confirm}
        action={t.common.remove}
        onConfirm={() => {
          const { name } = removing!;
          setRemoving(null);
          void act(() => call('plugin.remove', { name }));
        }}
      />
    </Section>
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
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-x-4 gap-y-3">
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
      <div className="col-span-full grid gap-1">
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
