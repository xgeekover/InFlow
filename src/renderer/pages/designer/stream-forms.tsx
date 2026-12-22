import { Plus, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { Conditions } from '@/components/conditions.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import { Field, Section, Toggle } from '@/components/ui/misc.tsx';
import { Select } from '@/components/ui/select.tsx';
import { useLocale } from '@/i18n/index.tsx';
import type { Defs } from '@/lib/definitions.ts';
import { useEntities } from '@/lib/queries.ts';
import type { FlowNode, NodeOf } from '../../../shared/model.ts';
import {
  ChannelField,
  firstOperation,
  NumberField,
  OperationFields,
  PickField,
  type SetData,
  TextField,
} from './fields.tsx';

const FUNCTIONS = ['count', 'sum', 'avg', 'min', 'max', 'first', 'last'] as const;

/** Settings of the steps that only a stream has. */
export function StreamForm({ node, defs, set }: { node: FlowNode; defs: Defs; set: SetData }): ReactNode {
  const { t } = useLocale();
  const f = t.form;
  switch (node.kind) {
    case 'source':
      return <SourceForm node={node} defs={defs} set={set} />;
    case 'filter':
    case 'route':
      return (
        <Section title={f.where}>
          <Conditions value={node.data.when} onChange={(when) => set({ when })} placeholder="payload.status" />
        </Section>
      );
    case 'transform':
      return (
        <>
          <PickField
            label={f.mapping}
            value={node.data.mappingId ?? ''}
            onChange={(v) => set({ mappingId: v || null })}
            options={[
              { value: '', label: t.common.none },
              ...defs.mappings.map((m) => ({ value: m.id, label: m.name })),
            ]}
          />
          {node.data.mappingId === null && (
            <Field label={f.template} hint={f.templateHint}>
              {(id) => (
                <Textarea
                  id={id}
                  rows={8}
                  value={node.data.template}
                  onChange={(e) => set({ template: e.target.value })}
                />
              )}
            </Field>
          )}
        </>
      );
    case 'dedupe':
      return (
        <>
          <TextField
            label={f.dedupeKey}
            value={node.data.key}
            placeholder="payload.id"
            onChange={(key) => set({ key })}
          />
          <NumberField
            label={f.dedupeSize}
            min={1}
            max={1_000_000}
            value={node.data.size}
            onChange={(size) => set({ size })}
          />
        </>
      );
    case 'throttle':
      return (
        <NumberField
          label={f.perSecond}
          integer={false}
          min={0.1}
          max={1_000_000}
          value={node.data.perSecond}
          onChange={(perSecond) => set({ perSecond })}
        />
      );
    case 'window':
      return <WindowForm node={node} set={set} />;
    case 'sink':
      return <SinkForm node={node} defs={defs} set={set} />;
    case 'trigger':
      return <TriggerForm node={node} set={set} />;
    default:
      return null;
  }
}

function SourceForm({ node, defs, set }: { node: NodeOf<'source'>; defs: Defs; set: SetData }) {
  const { t } = useLocale();
  const f = t.form;
  const d = node.data;
  const source = defs.manifestOf(d.channelId)?.source;
  return (
    <>
      <ChannelField
        label={f.channel}
        value={d.channelId}
        defs={defs}
        onChange={(channelId) => {
          const next = defs.manifestOf(channelId)?.source;
          set({ channelId, address: '', listen: next !== undefined && !next.connects });
        }}
      />
      {source && source.kind !== 'poll' && source.addressKey && (
        <TextField label={f.sourceAddress} value={d.address} onChange={(address) => set({ address })} />
      )}
      {source?.kind === 'log' && (
        <>
          <PickField
            label={f.startFrom}
            value={d.from}
            onChange={(from) => set({ from })}
            options={[
              { value: 'latest', label: f.latest },
              { value: 'earliest', label: f.earliest },
            ]}
          />
          <TextField label={f.groupId} value={d.groupId} onChange={(groupId) => set({ groupId })} />
        </>
      )}
      {source?.kind === 'push' && (
        <>
          {source.listens && source.connects && (
            <Toggle label={f.listen} checked={d.listen} onChange={(listen) => set({ listen })} />
          )}
          <PickField
            label={f.overflow}
            value={d.overflow}
            onChange={(overflow) => set({ overflow })}
            options={[
              { value: 'block', label: f.overflowBlock },
              { value: 'dropOldest', label: f.overflowOldest },
              { value: 'dropNewest', label: f.overflowNewest },
            ]}
          />
        </>
      )}
      {source?.kind === 'poll' && (
        <>
          <Field label={f.query} hint={f.queryHint}>
            {(id) => <Textarea id={id} rows={6} value={d.query} onChange={(e) => set({ query: e.target.value })} />}
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <TextField
              label={f.cursorField}
              value={d.cursorField}
              placeholder="id"
              onChange={(cursorField) => set({ cursorField })}
            />
            <TextField label={f.cursorStart} value={d.cursorStart} onChange={(cursorStart) => set({ cursorStart })} />
            <NumberField
              label={f.pollMs}
              min={50}
              max={3_600_000}
              value={d.pollMs}
              onChange={(pollMs) => set({ pollMs })}
            />
          </div>
        </>
      )}
    </>
  );
}

function WindowForm({ node, set }: { node: NodeOf<'window'>; set: SetData }) {
  const { t } = useLocale();
  const f = t.form;
  const d = node.data;
  const change = (at: number, changes: object) =>
    set({ aggregates: d.aggregates.map((a, i) => (i === at ? { ...a, ...changes } : a)) });
  return (
    <>
      <TextField label={f.windowKey} value={d.key} placeholder="payload.line" onChange={(key) => set({ key })} />
      <div className="grid grid-cols-2 gap-3">
        <PickField
          label={f.windowBy}
          value={d.by}
          onChange={(by) => set({ by })}
          options={[
            { value: 'time', label: f.byTime },
            { value: 'count', label: f.byCount },
          ]}
        />
        {d.by === 'time' ? (
          <NumberField label={f.ms} min={100} max={86_400_000} value={d.ms} onChange={(ms) => set({ ms })} />
        ) : (
          <NumberField label={f.count} min={1} max={1_000_000} value={d.count} onChange={(count) => set({ count })} />
        )}
        <NumberField
          label={f.maxKeys}
          min={1}
          max={100_000}
          value={d.maxKeys}
          onChange={(maxKeys) => set({ maxKeys })}
        />
      </div>
      <Section
        title={f.aggregates}
        action={
          <Button
            size="iconSm"
            variant="ghost"
            aria-label={f.addAggregate}
            title={f.addAggregate}
            disabled={d.aggregates.length >= 30}
            onClick={() =>
              set({
                aggregates: [...d.aggregates, { as: `value${d.aggregates.length + 1}`, fn: 'avg', field: 'payload.' }],
              })
            }
          >
            <Plus />
          </Button>
        }
      >
        {d.aggregates.map((a, i) => (
          <div key={i} className="grid grid-cols-[1fr_auto] gap-1.5 rounded-md bg-muted/60 p-1.5">
            <div className="grid grid-cols-2 gap-1.5">
              <Input
                aria-label={t.common.name}
                value={a.as}
                maxLength={100}
                onChange={(e) => e.target.value && change(i, { as: e.target.value })}
              />
              <Select
                aria-label={f.aggregates}
                value={a.fn}
                onChange={(fn) => change(i, { fn })}
                options={FUNCTIONS.map((fn) => ({ value: fn, label: f[`fn_${fn}`] }))}
              />
              {a.fn !== 'count' && (
                <Input
                  aria-label={f.left}
                  className="col-span-2 font-mono text-xs"
                  value={a.field}
                  placeholder="payload.temperature"
                  onChange={(e) => change(i, { field: e.target.value })}
                />
              )}
            </div>
            <Button
              size="iconSm"
              variant="ghost"
              aria-label={t.common.remove}
              disabled={d.aggregates.length === 1}
              onClick={() => set({ aggregates: d.aggregates.filter((_, k) => k !== i) })}
            >
              <X />
            </Button>
          </div>
        ))}
      </Section>
    </>
  );
}

function SinkForm({ node, defs, set }: { node: NodeOf<'sink'>; defs: Defs; set: SetData }) {
  const { t } = useLocale();
  const f = t.form;
  const d = node.data;
  return (
    <>
      <ChannelField
        label={f.channel}
        value={d.channelId}
        defs={defs}
        onChange={(channelId) =>
          set({
            channelId,
            ...(defs.manifestOf(channelId) === defs.manifestOf(d.channelId)
              ? {}
              : { operation: firstOperation(defs, channelId), params: {}, address: '' }),
          })
        }
      />
      <OperationFields value={d} defs={defs} set={set} owner={node.label} payloadHint={f.templateHint} />
      <Section title={f.batching}>
        <div className="grid grid-cols-2 gap-3">
          <NumberField
            label={f.batchSize}
            min={1}
            max={5000}
            value={d.batchSize}
            onChange={(batchSize) => set({ batchSize })}
          />
          <NumberField label={f.lingerMs} max={10_000} value={d.lingerMs} onChange={(lingerMs) => set({ lingerMs })} />
          <NumberField label={f.lanes} min={1} max={64} value={d.lanes} onChange={(lanes) => set({ lanes })} />
          <TextField
            label={f.laneKey}
            value={d.laneKey}
            placeholder="payload.orderNo"
            onChange={(laneKey) => set({ laneKey })}
          />
        </div>
      </Section>
      <Section title={f.timing}>
        <div className="grid grid-cols-2 gap-3">
          <NumberField
            label={f.timeout}
            min={1}
            max={600_000}
            value={d.timeoutMs}
            onChange={(timeoutMs) => set({ timeoutMs })}
          />
          <NumberField
            label={f.retry}
            min={1}
            max={100}
            value={d.retry.attempts}
            onChange={(attempts) => set({ retry: { ...d.retry, attempts } })}
          />
          <NumberField
            label={f.retryDelay}
            max={600_000}
            value={d.retry.delayMs}
            onChange={(delayMs) => set({ retry: { ...d.retry, delayMs } })}
          />
          <NumberField
            label={f.backoff}
            integer={false}
            min={1}
            max={10}
            value={d.retry.backoff}
            onChange={(backoff) => set({ retry: { ...d.retry, backoff } })}
          />
        </div>
        <PickField
          label={f.onExhausted}
          value={d.onExhausted}
          onChange={(onExhausted) => set({ onExhausted })}
          options={[
            { value: 'dlq', label: f.toDlq },
            { value: 'stop', label: f.toStop },
          ]}
        />
      </Section>
    </>
  );
}

function TriggerForm({ node, set }: { node: NodeOf<'trigger'>; set: SetData }) {
  const { t } = useLocale();
  const f = t.form;
  const d = node.data;
  const { items } = useEntities('workflows');
  return (
    <>
      <PickField
        label={t.nav.workflow}
        value={d.workflowId}
        placeholder={f.chooseWorkflow}
        onChange={(workflowId) => set({ workflowId })}
        options={items.map((w) => ({ value: w.id, label: w.name }))}
      />
      <div className="grid grid-cols-2 gap-3">
        <NumberField
          label={f.batchSize}
          min={1}
          max={5000}
          value={d.batchSize}
          onChange={(batchSize) => set({ batchSize })}
        />
        <NumberField label={f.lingerMs} max={60_000} value={d.lingerMs} onChange={(lingerMs) => set({ lingerMs })} />
        <NumberField
          label={f.maxPending}
          min={1}
          max={100}
          value={d.maxPending}
          onChange={(maxPending) => set({ maxPending })}
        />
      </div>
    </>
  );
}
