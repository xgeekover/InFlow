import { Copy, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { Assertions, Conditions } from '@/components/conditions.tsx';
import { KeyValues } from '@/components/key-values.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import { Field, Section, Toggle } from '@/components/ui/misc.tsx';
import { useLocale } from '@/i18n/index.tsx';
import type { Defs } from '@/lib/definitions.ts';
import { FAILABLE, type GraphIssue } from '../../../core/graph.ts';
import { FaultSpec, type FlowNode, type GraphType, KINDS, type NodeKind, type NodeOf } from '../../../shared/model.ts';
import { FileForm, LineForm, LoadForm, PipelineForm, WorkflowForm } from './engine-forms.tsx';
import {
  ChannelField,
  FaultFields,
  firstOperation,
  NumberField,
  OperationFields,
  PickField,
  SaveAs,
  type SetData,
  TextField,
} from './fields.tsx';
import { StreamForm } from './stream-forms.tsx';

type Update = (change: Partial<FlowNode> | { data: FlowNode['data'] }, tag: string) => void;
/** Steps that only lead the way: they cannot fail. */
const PLAIN: NodeKind[] = ['start', 'end', 'fork', 'join', 'condition', ...KINDS.pipeline];

export function Inspector({
  type,
  own,
  node,
  defs,
  issues,
  onChange,
  onRemove,
  onDuplicate,
}: {
  type: GraphType;
  /** ID of what is being edited, which must not call itself. */
  own: string;
  node: FlowNode;
  defs: Defs;
  issues: GraphIssue[];
  onChange: Update;
  onRemove: () => void;
  onDuplicate: () => void;
}) {
  const { t } = useLocale();
  return (
    <div className="grid gap-4 p-4" data-testid="inspector">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">{t.node[node.kind]}</h3>
        <div className="flex">
          <Button
            size="iconSm"
            variant="ghost"
            aria-label={t.designer.duplicate}
            title={t.designer.duplicate}
            onClick={onDuplicate}
            disabled={node.kind === 'start'}
          >
            <Copy />
          </Button>
          <Button
            size="iconSm"
            variant="danger"
            aria-label={t.designer.deleteNode}
            title={t.designer.deleteNode}
            onClick={onRemove}
          >
            <Trash2 />
          </Button>
        </div>
      </div>
      {issues.length > 0 && (
        <ul className="grid gap-1 text-xs">
          {issues.map((i) => (
            <li key={i.code + (i.detail ?? '')} className={i.severity === 'error' ? 'text-bad' : 'text-warn'}>
              {t.issue[i.code]}
              {i.detail && i.code !== 'missingRef' ? ` (${i.detail})` : ''}
            </li>
          ))}
        </ul>
      )}
      <Field label={t.designer.label}>
        {(id) => (
          <Input
            id={id}
            value={node.label}
            placeholder={t.node[node.kind]}
            maxLength={120}
            onChange={(e) => onChange({ label: e.target.value }, 'label')}
          />
        )}
      </Field>
      <NodeForm node={node} own={own} defs={defs} onChange={onChange} />
      {!PLAIN.includes(node.kind) && (
        <Toggle
          label={t.designer.continueOnFail}
          checked={node.continueOnFail}
          onChange={(continueOnFail) => onChange({ continueOnFail }, '')}
        />
      )}
      {type === 'workflow' && FAILABLE.includes(node.kind) && (
        <Toggle
          label={t.designer.repeatable}
          checked={node.repeatable}
          onChange={(repeatable) => onChange({ repeatable }, '')}
        />
      )}
    </div>
  );
}

function NodeForm({
  node,
  own,
  defs,
  onChange,
}: {
  node: FlowNode;
  own: string;
  defs: Defs;
  onChange: Update;
}): ReactNode {
  const { t } = useLocale();
  const f = t.form;
  /** Merges into the node's data; edits to one field in a row are one undo step. */
  const set: SetData = (changes) =>
    onChange({ data: { ...node.data, ...changes } as FlowNode['data'] }, Object.keys(changes).join());
  switch (node.kind) {
    case 'action':
      return <ActionForm node={node} defs={defs} set={set} />;
    case 'file':
      return <FileForm node={node} set={set} />;
    case 'workflow':
      return <WorkflowForm node={node} set={set} own={own} />;
    case 'pipeline':
      return <PipelineForm node={node} set={set} defs={defs} />;
    case 'line':
      return <LineForm node={node} set={set} />;
    case 'load':
      return <LoadForm node={node} set={set} />;
    case 'fault':
      return <FaultForm node={node} defs={defs} set={set} />;
    case 'verify':
      return <VerifyForm node={node} defs={defs} set={set} />;
    case 'loop':
      return <LoopForm node={node} set={set} />;
    case 'expect': {
      const d = node.data;
      return (
        <>
          <ChannelField
            label={f.channel}
            value={d.channelId}
            defs={defs}
            onChange={(channelId) => set({ channelId })}
          />
          <PickField
            label={f.observe}
            value={d.observe}
            onChange={(observe) => set({ observe })}
            options={[
              { value: 'received', label: f.received },
              { value: 'emitted', label: f.emitted },
            ]}
          />
          <TextField label={f.addressFilter} value={d.address} onChange={(address) => set({ address })} />
          <div className="grid grid-cols-2 gap-3">
            <NumberField label={f.count} min={1} max={1_000_000} value={d.count} onChange={(count) => set({ count })} />
            <NumberField
              label={f.timeout}
              min={1}
              max={3_600_000}
              value={d.timeoutMs}
              onChange={(timeoutMs) => set({ timeoutMs })}
            />
          </div>
          <Toggle
            label={f.matchCorrelation}
            checked={d.matchCorrelation}
            onChange={(matchCorrelation) => set({ matchCorrelation })}
          />
          <Section title={f.where}>
            <Conditions value={d.where} onChange={(where) => set({ where })} />
          </Section>
          <Section title={f.assertions}>
            <Assertions value={d.assertions} onChange={(assertions) => set({ assertions })} />
          </Section>
          <SchemaField label={f.schema} value={d.schemaId} defs={defs} onChange={(schemaId) => set({ schemaId })} />
          <SaveAs value={d.saveAs} onChange={(saveAs) => set({ saveAs })} />
        </>
      );
    }
    case 'assert':
      return (
        <Section title={f.assertions}>
          <Assertions value={node.data.assertions} onChange={(assertions) => set({ assertions })} />
        </Section>
      );
    case 'condition':
      return (
        <Section title={f.where}>
          <Conditions value={node.data.when} onChange={(when) => set({ when })} placeholder="last.status" />
        </Section>
      );
    case 'set':
      return (
        <Section title={f.values}>
          <KeyValues
            value={node.data.values}
            onChange={(values) => set({ values })}
            valuePlaceholder="{{last.payload.id}}"
          />
        </Section>
      );
    case 'delay':
      return <NumberField label={f.ms} max={3_600_000} value={node.data.ms} onChange={(ms) => set({ ms })} />;
    case 'map':
      return (
        <>
          <PickField
            label={f.mapping}
            value={node.data.mappingId}
            placeholder={t.common.none}
            onChange={(mappingId) => set({ mappingId })}
            options={defs.mappings.map((m) => ({ value: m.id, label: m.name }))}
          />
          <TextField label={f.input} value={node.data.input} onChange={(input) => set({ input })} />
          <SaveAs value={node.data.saveAs} onChange={(saveAs) => saveAs && set({ saveAs })} />
        </>
      );
    case 'end':
      return (
        <PickField
          label={f.outcome}
          value={node.data.outcome}
          onChange={(outcome) => set({ outcome })}
          options={[
            { value: 'auto', label: f.outcomeAuto },
            { value: 'fail', label: f.outcomeFail },
          ]}
        />
      );
    default:
      return <StreamForm node={node} defs={defs} set={set} />;
  }
}

function LoopForm({ node, set }: { node: NodeOf<'loop'>; set: SetData }) {
  const { t } = useLocale();
  const f = t.form;
  const d = node.data;
  return (
    <>
      <PickField
        label={f.loopKind}
        value={d.kind}
        onChange={(kind) => set({ kind })}
        options={[
          { value: 'count', label: f.loopCount },
          { value: 'each', label: f.loopEach },
          { value: 'while', label: f.loopWhile },
        ]}
      />
      {d.kind === 'count' && (
        <NumberField label={f.count} max={1_000_000} value={d.count} onChange={(count) => set({ count })} />
      )}
      {d.kind === 'each' && (
        <Field label={f.list} hint='["A","B"], {{last.payload.items}}'>
          {(id) => <Textarea id={id} value={d.list} onChange={(e) => set({ list: e.target.value })} />}
        </Field>
      )}
      {d.kind === 'while' ? (
        <>
          <Conditions value={d.when} onChange={(when) => set({ when })} placeholder="last.payload.status" />
          <NumberField
            label={f.maxIterations}
            min={1}
            max={1_000_000}
            value={d.maxIterations}
            onChange={(maxIterations) => set({ maxIterations })}
          />
        </>
      ) : (
        <NumberField
          label={f.concurrency}
          min={1}
          max={500}
          value={d.concurrency}
          onChange={(concurrency) => set({ concurrency })}
        />
      )}
      <Toggle
        label={f.newCorrelation}
        checked={d.newCorrelation}
        onChange={(newCorrelation) => set({ newCorrelation })}
      />
    </>
  );
}

function VerifyForm({ node, defs, set }: { node: NodeOf<'verify'>; defs: Defs; set: SetData }) {
  const { t } = useLocale();
  const f = t.form;
  const d = node.data;
  const side = (key: 'from' | 'to', sides: ('received' | 'emitted' | 'sent')[]) => (
    <Section title={f[key]}>
      <ChannelField
        label={f.channel}
        value={d[`${key}ChannelId`]}
        defs={defs}
        onChange={(v) => set({ [`${key}ChannelId`]: v })}
      />
      <PickField
        label={f.side}
        value={d[`${key}Side`]}
        onChange={(v) => set({ [`${key}Side`]: v })}
        options={sides.map((s) => ({ value: s, label: f[s] }))}
      />
      <TextField label={f.addressFilter} value={d[`${key}Address`]} onChange={(v) => set({ [`${key}Address`]: v })} />
      <TextField
        label={f.keyPath}
        placeholder="orderNo"
        value={d[`${key}Key`]}
        onChange={(v) => set({ [`${key}Key`]: v })}
      />
      <Conditions value={d[`${key}Where`]} onChange={(v) => set({ [`${key}Where`]: v })} />
    </Section>
  );
  return (
    <>
      {side('from', ['sent', 'received', 'emitted'])}
      {side('to', ['received', 'emitted'])}
      <Section title={t.node.groupCheck}>
        <div className="grid grid-cols-2 gap-3">
          <NumberField label={f.maxMissing} value={d.maxMissing} onChange={(maxMissing) => set({ maxMissing })} />
          <NumberField
            label={f.maxDuplicates}
            value={d.maxDuplicates}
            onChange={(maxDuplicates) => set({ maxDuplicates })}
          />
          <NumberField
            label={f.maxLatency}
            integer={false}
            value={d.maxLatencyMs}
            onChange={(maxLatencyMs) => set({ maxLatencyMs })}
          />
          <NumberField
            label={f.percentile}
            integer={false}
            min={1}
            max={100}
            value={d.percentile}
            onChange={(percentile) => set({ percentile })}
          />
          <NumberField
            label={f.timeout}
            max={3_600_000}
            value={d.timeoutMs}
            onChange={(timeoutMs) => set({ timeoutMs })}
          />
        </div>
        <Toggle label={f.ordered} checked={d.ordered} onChange={(ordered) => set({ ordered })} />
      </Section>
    </>
  );
}

function ActionForm({ node, defs, set }: { node: NodeOf<'action'>; defs: Defs; set: SetData }) {
  const { t } = useLocale();
  const f = t.form;
  const d = node.data;
  const manifest = defs.manifestOf(d.channelId);
  const canBeSystem = manifest !== undefined && manifest.simulator !== 'none';
  const interfaces = defs.interfaces.filter((i) => i.channelId === d.channelId);
  return (
    <>
      <ChannelField
        label={f.channel}
        value={d.channelId}
        defs={defs}
        onChange={(channelId) => {
          const same = defs.manifestOf(channelId) === manifest;
          set({
            channelId,
            interfaceId: null,
            ...(same ? {} : { operation: firstOperation(defs, channelId), actor: 'peer', params: {}, address: '' }),
          });
        }}
      />
      {interfaces.length > 0 && (
        <PickField
          label={f.interface}
          value={d.interfaceId ?? ''}
          onChange={(v) => {
            const def = interfaces.find((i) => i.id === v);
            set(
              def
                ? {
                    interfaceId: v,
                    actor: 'peer',
                    operation: def.operation,
                    address: def.address,
                    params: def.params,
                    headers: def.headers,
                    payload: def.payload,
                    responseSchemaId: def.responseSchemaId,
                  }
                : { interfaceId: null },
            );
          }}
          options={[{ value: '', label: t.common.none }, ...interfaces.map((i) => ({ value: i.id, label: i.name }))]}
        />
      )}
      {canBeSystem && (
        <PickField
          label={f.actor}
          value={d.actor}
          onChange={(actor) => set({ actor, operation: firstOperation(defs, d.channelId, actor as 'peer') })}
          options={[
            { value: 'peer', label: f.actorPeer },
            { value: 'system', label: f.actorSystem },
          ]}
        />
      )}
      <OperationFields value={d} defs={defs} actor={d.actor} set={set} owner={node.label} />
      <Section title={f.assertions}>
        <Assertions value={d.assertions} onChange={(assertions) => set({ assertions })} />
        <SchemaField
          label={f.responseSchema}
          value={d.responseSchemaId}
          defs={defs}
          onChange={(responseSchemaId) => set({ responseSchemaId })}
        />
      </Section>
      <Section title={f.timing}>
        <div className="grid grid-cols-2 gap-3">
          <NumberField
            label={f.timeout}
            min={1}
            max={3_600_000}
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
          <NumberField
            label={f.poll}
            max={3_600_000}
            value={d.poll.timeoutMs}
            onChange={(timeoutMs) => set({ poll: { ...d.poll, timeoutMs } })}
          />
          <NumberField
            label={f.pollInterval}
            min={10}
            max={600_000}
            value={d.poll.intervalMs}
            onChange={(intervalMs) => set({ poll: { ...d.poll, intervalMs } })}
          />
        </div>
      </Section>
      <SaveAs value={d.saveAs} onChange={(saveAs) => set({ saveAs })} />
    </>
  );
}

function FaultForm({ node, defs, set }: { node: NodeOf<'fault'>; defs: Defs; set: SetData }) {
  const { t } = useLocale();
  const f = t.form;
  const d = node.data;
  return (
    <>
      <ChannelField label={f.channel} value={d.channelId} defs={defs} onChange={(channelId) => set({ channelId })} />
      <PickField
        label={f.faultAction}
        value={d.action}
        onChange={(action) =>
          set({ action, ...(action === 'inject' && !d.spec ? { spec: FaultSpec.parse({ kind: 'delay' }) } : {}) })
        }
        options={[
          { value: 'inject', label: f.inject },
          { value: 'clear', label: f.clear },
        ]}
      />
      {d.action === 'inject' && <FaultFields value={d.spec} onChange={(spec) => set({ spec })} />}
    </>
  );
}

function SchemaField({
  label,
  value,
  defs,
  onChange,
}: {
  label: string;
  value: string | null;
  defs: Defs;
  onChange: (v: string | null) => void;
}) {
  const { t } = useLocale();
  return (
    <PickField
      label={label}
      value={value ?? ''}
      onChange={(v) => onChange(v || null)}
      options={[{ value: '', label: t.common.none }, ...defs.schemas.map((s) => ({ value: s.id, label: s.name }))]}
    />
  );
}
