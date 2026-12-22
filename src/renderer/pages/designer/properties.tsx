import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { KeyValues } from '@/components/key-values.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import { Field, Section, Toggle } from '@/components/ui/misc.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { newId } from '@/lib/utils.ts';
import { type GraphType, type Pipeline, Schedule, type Workflow } from '../../../shared/model.ts';
import type { Flow } from './editor.ts';
import { NumberField, PickField, TextField } from './fields.tsx';

/** Null when the text is not an object. */
export function parseInput(text: string): Record<string, unknown> | null {
  if (text.trim() === '') return {};
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** What is shown while no step is selected: settings of the whole flow. */
export function FlowProperties({
  type,
  flow,
  change,
  input,
  onInput,
}: {
  type: GraphType;
  flow: Flow;
  change: (make: (f: Flow) => Flow, tag?: string) => void;
  input: string;
  onInput: (v: string) => void;
}) {
  const { t } = useLocale();
  const d = t.designer;
  const set = (changes: Partial<Workflow> & Partial<Pipeline>) =>
    change((f) => ({ ...f, ...changes }) as Flow, Object.keys(changes).join());
  return (
    <div className="grid gap-4 p-4" data-testid="flow-properties">
      <h3 className="font-semibold">
        {type === 'scenario' ? d.scenarioProperties : type === 'workflow' ? d.workflowProperties : d.pipelineProperties}
      </h3>
      <Field label={t.common.name} error={flow.name.trim() === '' ? ' ' : undefined}>
        {(id) => (
          <Input
            id={id}
            aria-invalid={flow.name.trim() === ''}
            value={flow.name}
            maxLength={120}
            onChange={(e) => set({ name: e.target.value })}
          />
        )}
      </Field>
      <Field label={t.common.description}>
        {(id) => (
          <Textarea
            id={id}
            className="font-sans text-sm"
            value={flow.description}
            maxLength={4000}
            onChange={(e) => set({ description: e.target.value })}
          />
        )}
      </Field>
      {type === 'pipeline' ? (
        <StreamSettings value={flow as Pipeline} set={set} />
      ) : (
        <NumberField
          label={d.timeout}
          min={1000}
          max={type === 'workflow' ? 604_800_000 : 86_400_000}
          value={(flow as Workflow).timeoutMs}
          onChange={(timeoutMs) => set({ timeoutMs })}
        />
      )}
      {type === 'workflow' && <WorkflowSettings value={flow as Workflow} set={set} input={input} onInput={onInput} />}
      <Section title={d.variables}>
        <KeyValues value={flow.variables} onChange={(variables) => set({ variables })} />
      </Section>
      <p className="text-muted-foreground text-xs">{type === 'pipeline' ? d.selectNodeStream : d.selectNode}</p>
    </div>
  );
}

function WorkflowSettings({
  value: w,
  set,
  input,
  onInput,
}: {
  value: Workflow;
  set: (c: Partial<Workflow>) => void;
  input: string;
  onInput: (v: string) => void;
}) {
  const { t } = useLocale();
  const d = t.designer;
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <NumberField
          label={d.maxConcurrent}
          min={1}
          max={500}
          value={w.maxConcurrent}
          onChange={(maxConcurrent) => set({ maxConcurrent })}
        />
        <NumberField
          label={d.maxQueued}
          max={100_000}
          value={w.maxQueued}
          onChange={(maxQueued) => set({ maxQueued })}
        />
      </div>
      <PickField
        label={d.onRestart}
        value={w.onRestart}
        onChange={(v) => set({ onRestart: v as 'resume' })}
        options={[
          { value: 'resume', label: d.resume },
          { value: 'abort', label: d.abort },
        ]}
      />
      <Field label={d.startInput} hint={d.inputHint} error={parseInput(input) === null ? d.inputInvalid : undefined}>
        {(id) => (
          <Textarea
            id={id}
            rows={3}
            value={input}
            placeholder='{"orderNo": "WO-1"}'
            onChange={(e) => onInput(e.target.value)}
          />
        )}
      </Field>
      <TextField
        label={d.output}
        value={w.output}
        placeholder="{{result.payload}}"
        onChange={(output) => set({ output })}
      />
      <Section
        title={d.schedules}
        action={
          <Button
            size="iconSm"
            variant="ghost"
            aria-label={d.addSchedule}
            title={d.addSchedule}
            disabled={w.schedules.length >= 20}
            onClick={() => set({ schedules: [...w.schedules, Schedule.parse({ id: newId() })] })}
          >
            <Plus />
          </Button>
        }
      >
        {w.schedules.map((s) => (
          <ScheduleForm
            key={s.id}
            value={s}
            onChange={(next) => set({ schedules: w.schedules.map((x) => (x.id === s.id ? next : x)) })}
            onRemove={() => set({ schedules: w.schedules.filter((x) => x.id !== s.id) })}
          />
        ))}
      </Section>
    </>
  );
}

function ScheduleForm({
  value: s,
  onChange,
  onRemove,
}: {
  value: Schedule;
  onChange: (s: Schedule) => void;
  onRemove: () => void;
}) {
  const { t, lang } = useLocale();
  const d = t.designer;
  const set = (changes: Partial<Schedule>) => onChange({ ...s, ...changes });
  const { data } = useQuery({
    queryKey: ['schedule', s.kind, s.cron, s.timezone, s.everyMs],
    queryFn: () => call('schedule.preview', { schedule: s }),
    placeholderData: keepPreviousData,
  });
  return (
    <div className="grid gap-3 rounded-md border p-3" data-testid="schedule">
      <div className="flex items-center justify-between">
        <Toggle label={t.common.enabled} checked={s.enabled} onChange={(enabled) => set({ enabled })} />
        <Button size="iconSm" variant="danger" aria-label={t.common.remove} onClick={onRemove}>
          <Trash2 />
        </Button>
      </div>
      <PickField
        label={d.schedules}
        value={s.kind}
        onChange={(kind) => set({ kind: kind as 'cron' })}
        options={[
          { value: 'cron', label: d.cron },
          { value: 'interval', label: d.interval },
        ]}
      />
      {s.kind === 'cron' ? (
        <>
          <TextField
            label={d.cron}
            value={s.cron}
            maxLength={200}
            placeholder="0 9 * * 1-5"
            onChange={(cron) => set({ cron })}
          />
          <TextField
            label={d.timezone}
            value={s.timezone}
            maxLength={60}
            placeholder="Asia/Seoul"
            onChange={(timezone) => set({ timezone })}
          />
        </>
      ) : (
        <NumberField
          label={d.everyMs}
          min={1000}
          max={31_536_000_000}
          value={s.everyMs}
          onChange={(everyMs) => set({ everyMs })}
        />
      )}
      <PickField
        label={d.missed}
        value={s.missed}
        onChange={(missed) => set({ missed: missed as 'skip' })}
        options={[
          { value: 'skip', label: d.missedSkip },
          { value: 'once', label: d.missedOnce },
        ]}
      />
      <Section title={d.startInput}>
        <KeyValues value={s.input} onChange={(input) => set({ input })} />
      </Section>
      {data &&
        (data.error ? (
          <p className="text-bad text-xs">{data.error}</p>
        ) : (
          <p className="text-muted-foreground text-xs">
            {d.nextTimes}:{' '}
            {data.next
              .slice(0, 3)
              .map((x) => new Date(x).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'medium' }))
              .join(', ')}
          </p>
        ))}
    </div>
  );
}

function StreamSettings({ value: p, set }: { value: Pipeline; set: (c: Partial<Pipeline>) => void }) {
  const { t } = useLocale();
  const d = t.designer;
  return (
    <>
      <Toggle label={d.autoStart} checked={p.autoStart} onChange={(autoStart) => set({ autoStart })} />
      <Section title={d.engineSettings}>
        <div className="grid grid-cols-2 gap-3">
          <NumberField label={d.workers} min={1} max={16} value={p.workers} onChange={(workers) => set({ workers })} />
          <NumberField
            label={d.memoryMb}
            min={64}
            max={8192}
            value={p.memoryMb}
            onChange={(memoryMb) => set({ memoryMb })}
          />
          <NumberField
            label={d.queueSize}
            min={10}
            max={100_000}
            value={p.queueSize}
            onChange={(queueSize) => set({ queueSize })}
          />
          <NumberField
            label={d.inboxSize}
            min={100}
            max={10_000_000}
            value={p.inboxSize}
            onChange={(inboxSize) => set({ inboxSize })}
          />
          <NumberField
            label={d.dlqSize}
            min={1}
            max={10_000_000}
            value={p.dlqSize}
            onChange={(dlqSize) => set({ dlqSize })}
          />
          <NumberField
            label={d.retentionHours}
            integer={false}
            max={8760}
            value={p.retentionHours}
            onChange={(retentionHours) => set({ retentionHours })}
          />
          <NumberField
            label={d.commitMs}
            min={50}
            max={60_000}
            value={p.commitMs}
            onChange={(commitMs) => set({ commitMs })}
          />
          <NumberField
            label={d.traceSample}
            integer={false}
            max={1}
            value={p.traceSample}
            onChange={(traceSample) => set({ traceSample })}
          />
        </div>
      </Section>
    </>
  );
}
