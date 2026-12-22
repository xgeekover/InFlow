import { Copy, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { Assertions, Conditions } from '@/components/conditions.tsx';
import { ConfigForm } from '@/components/config-form.tsx';
import { KeyValues } from '@/components/key-values.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import { Field, Section, Toggle } from '@/components/ui/misc.tsx';
import { NumberInput } from '@/components/ui/number.tsx';
import { Select } from '@/components/ui/select.tsx';
import { useLocale } from '@/i18n/index.tsx';
import type { Defs } from '@/lib/definitions.ts';
import type { GraphIssue } from '../../../core/graph.ts';
import { FAULT_KINDS, FaultSpec, type FlowNode, type NodeOf } from '../../../shared/model.ts';
import { UNSET } from './editor.ts';

type Update = (change: Partial<FlowNode> | { data: FlowNode['data'] }, tag: string) => void;

export function Inspector({
  node,
  defs,
  issues,
  onChange,
  onRemove,
  onDuplicate,
}: {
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
      <NodeForm node={node} defs={defs} onChange={onChange} />
      {!['start', 'end', 'fork', 'join', 'condition'].includes(node.kind) && (
        <Toggle
          label={t.designer.continueOnFail}
          checked={node.continueOnFail}
          onChange={(continueOnFail) => onChange({ continueOnFail }, '')}
        />
      )}
    </div>
  );
}

function NodeForm({ node, defs, onChange }: { node: FlowNode; defs: Defs; onChange: Update }): ReactNode {
  const { t } = useLocale();
  const f = t.form;
  /** Merges into the node's data; edits to one field in a row are one undo step. */
  const set = (changes: Record<string, unknown>) =>
    onChange({ data: { ...node.data, ...changes } as FlowNode['data'] }, Object.keys(changes).join());
  switch (node.kind) {
    case 'action':
      return <ActionForm node={node} defs={defs} set={set} />;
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
          <Field label={f.observe}>
            {(id) => (
              <Select
                id={id}
                value={d.observe}
                onChange={(observe) => set({ observe })}
                options={[
                  { value: 'received', label: f.received },
                  { value: 'emitted', label: f.emitted },
                ]}
              />
            )}
          </Field>
          <Field label={f.addressFilter}>
            {(id) => (
              <Input
                id={id}
                value={d.address}
                className="font-mono text-xs"
                onChange={(e) => set({ address: e.target.value })}
              />
            )}
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label={f.count}>
              {(id) => (
                <NumberInput id={id} min={1} max={1_000_000} value={d.count} onChange={(count) => set({ count })} />
              )}
            </Field>
            <Field label={f.timeout}>
              {(id) => (
                <NumberInput
                  id={id}
                  min={1}
                  max={3_600_000}
                  value={d.timeoutMs}
                  onChange={(timeoutMs) => set({ timeoutMs })}
                />
              )}
            </Field>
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
      return (
        <Field label={f.ms}>
          {(id) => <NumberInput id={id} max={3_600_000} value={node.data.ms} onChange={(ms) => set({ ms })} />}
        </Field>
      );
    case 'map':
      return (
        <>
          <Field label={f.mapping}>
            {(id) => (
              <Select
                id={id}
                value={node.data.mappingId === UNSET ? '' : node.data.mappingId}
                placeholder={t.common.none}
                onChange={(mappingId) => set({ mappingId })}
                options={defs.mappings.map((m) => ({ value: m.id, label: m.name }))}
              />
            )}
          </Field>
          <Field label={f.input}>
            {(id) => (
              <Input
                id={id}
                value={node.data.input}
                className="font-mono text-xs"
                onChange={(e) => set({ input: e.target.value })}
              />
            )}
          </Field>
          <SaveAs value={node.data.saveAs} onChange={(saveAs) => saveAs && set({ saveAs })} />
        </>
      );
    case 'end':
      return (
        <Field label={f.outcome}>
          {(id) => (
            <Select
              id={id}
              value={node.data.outcome}
              onChange={(outcome) => set({ outcome })}
              options={[
                { value: 'auto', label: f.outcomeAuto },
                { value: 'fail', label: f.outcomeFail },
              ]}
            />
          )}
        </Field>
      );
    case 'loop': {
      const d = node.data;
      return (
        <>
          <Field label={f.loopKind}>
            {(id) => (
              <Select
                id={id}
                value={d.kind}
                onChange={(kind) => set({ kind })}
                options={[
                  { value: 'count', label: f.loopCount },
                  { value: 'each', label: f.loopEach },
                  { value: 'while', label: f.loopWhile },
                ]}
              />
            )}
          </Field>
          {d.kind === 'count' && (
            <Field label={f.count}>
              {(id) => <NumberInput id={id} max={1_000_000} value={d.count} onChange={(count) => set({ count })} />}
            </Field>
          )}
          {d.kind === 'each' && (
            <Field label={f.list} hint='["A","B"], {{last.payload.items}}'>
              {(id) => <Textarea id={id} value={d.list} onChange={(e) => set({ list: e.target.value })} />}
            </Field>
          )}
          {d.kind === 'while' && (
            <>
              <Conditions value={d.when} onChange={(when) => set({ when })} placeholder="last.payload.status" />
              <Field label={f.maxIterations}>
                {(id) => (
                  <NumberInput
                    id={id}
                    min={1}
                    max={1_000_000}
                    value={d.maxIterations}
                    onChange={(maxIterations) => set({ maxIterations })}
                  />
                )}
              </Field>
            </>
          )}
          {d.kind !== 'while' && (
            <Field label={f.concurrency}>
              {(id) => (
                <NumberInput
                  id={id}
                  min={1}
                  max={500}
                  value={d.concurrency}
                  onChange={(concurrency) => set({ concurrency })}
                />
              )}
            </Field>
          )}
          <Toggle
            label={f.newCorrelation}
            checked={d.newCorrelation}
            onChange={(newCorrelation) => set({ newCorrelation })}
          />
        </>
      );
    }
    case 'fault':
      return <FaultForm node={node} defs={defs} set={set} />;
    case 'verify': {
      const d = node.data;
      const side = (key: 'from' | 'to', sides: ('received' | 'emitted' | 'sent')[]) => (
        <Section title={f[key]}>
          <ChannelField
            label={f.channel}
            value={d[`${key}ChannelId`]}
            defs={defs}
            onChange={(v) => set({ [`${key}ChannelId`]: v })}
          />
          <Field label={f.side}>
            {(id) => (
              <Select
                id={id}
                value={d[`${key}Side`]}
                onChange={(v) => set({ [`${key}Side`]: v })}
                options={sides.map((s) => ({ value: s, label: f[s] }))}
              />
            )}
          </Field>
          <Field label={f.addressFilter}>
            {(id) => (
              <Input
                id={id}
                className="font-mono text-xs"
                value={d[`${key}Address`]}
                onChange={(e) => set({ [`${key}Address`]: e.target.value })}
              />
            )}
          </Field>
          <Field label={f.keyPath}>
            {(id) => (
              <Input
                id={id}
                className="font-mono text-xs"
                placeholder="payload.orderNo"
                value={d[`${key}Key`]}
                onChange={(e) => set({ [`${key}Key`]: e.target.value })}
              />
            )}
          </Field>
        </Section>
      );
      return (
        <>
          {side('from', ['sent', 'received', 'emitted'])}
          {side('to', ['received', 'emitted'])}
          <Section title={t.node.groupCheck}>
            <div className="grid grid-cols-2 gap-3">
              <Field label={f.maxMissing}>
                {(id) => <NumberInput id={id} value={d.maxMissing} onChange={(maxMissing) => set({ maxMissing })} />}
              </Field>
              <Field label={f.maxDuplicates}>
                {(id) => (
                  <NumberInput id={id} value={d.maxDuplicates} onChange={(maxDuplicates) => set({ maxDuplicates })} />
                )}
              </Field>
              <Field label={f.maxLatency}>
                {(id) => (
                  <NumberInput
                    id={id}
                    integer={false}
                    value={d.maxLatencyMs}
                    onChange={(maxLatencyMs) => set({ maxLatencyMs })}
                  />
                )}
              </Field>
              <Field label={f.percentile}>
                {(id) => (
                  <NumberInput
                    id={id}
                    integer={false}
                    min={1}
                    max={100}
                    value={d.percentile}
                    onChange={(percentile) => set({ percentile })}
                  />
                )}
              </Field>
              <Field label={f.timeout}>
                {(id) => (
                  <NumberInput
                    id={id}
                    max={3_600_000}
                    value={d.timeoutMs}
                    onChange={(timeoutMs) => set({ timeoutMs })}
                  />
                )}
              </Field>
            </div>
            <Toggle label={f.ordered} checked={d.ordered} onChange={(ordered) => set({ ordered })} />
          </Section>
        </>
      );
    }
    default:
      return null;
  }
}

function ActionForm({
  node,
  defs,
  set,
}: {
  node: NodeOf<'action'>;
  defs: Defs;
  set: (c: Record<string, unknown>) => void;
}) {
  const { t, lang } = useLocale();
  const f = t.form;
  const d = node.data;
  const manifest = defs.manifestOf(d.channelId);
  const canBeSystem = manifest !== undefined && manifest.simulator !== 'none';
  const operations = manifest?.operations.filter((o) => o.actors.includes(d.actor)) ?? [];
  const op = operations.find((o) => o.name === d.operation);
  const firstOf = (channelId: string, actor: 'peer' | 'system') =>
    defs.manifestOf(channelId)?.operations.find((o) => o.actors.includes(actor))?.name ?? UNSET;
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
            ...(same ? {} : { operation: firstOf(channelId, 'peer'), actor: 'peer', params: {}, address: '' }),
          });
        }}
      />
      {interfaces.length > 0 && (
        <Field label={f.interface}>
          {(id) => (
            <Select
              id={id}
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
              options={[
                { value: '', label: t.common.none },
                ...interfaces.map((i) => ({ value: i.id, label: i.name })),
              ]}
            />
          )}
        </Field>
      )}
      {canBeSystem && (
        <Field label={f.actor}>
          {(id) => (
            <Select
              id={id}
              value={d.actor}
              onChange={(actor) => set({ actor, operation: firstOf(d.channelId, actor as 'peer') })}
              options={[
                { value: 'peer', label: f.actorPeer },
                { value: 'system', label: f.actorSystem },
              ]}
            />
          )}
        </Field>
      )}
      {operations.length > 0 && (
        <Field label={f.operation}>
          {(id) => (
            <Select
              id={id}
              value={op ? d.operation : ''}
              onChange={(operation) => set({ operation })}
              options={operations.map((o) => ({ value: o.name, label: o.label[lang] }))}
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
              value={d.address}
              placeholder={op.addressPlaceholder}
              onChange={(e) => set({ address: e.target.value })}
            />
          )}
        </Field>
      )}
      {op && op.params.length > 0 && (
        <ConfigForm fields={op.params} value={d.params} onChange={(params) => set({ params })} owner={node.label} />
      )}
      {op?.hasPayload && (
        <Field
          label={f.payload}
          hint={f.payloadHint}
          error={
            defs.channel(d.channelId)?.codec.format === 'json' && !looksLikeJson(d.payload) ? f.invalidJson : undefined
          }
        >
          {(id) => <Textarea id={id} rows={7} value={d.payload} onChange={(e) => set({ payload: e.target.value })} />}
        </Field>
      )}
      {manifest?.headers && (
        <Section title={f.headers}>
          <KeyValues value={d.headers} onChange={(headers) => set({ headers })} />
        </Section>
      )}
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
          <Field label={f.timeout}>
            {(id) => (
              <NumberInput
                id={id}
                min={1}
                max={3_600_000}
                value={d.timeoutMs}
                onChange={(timeoutMs) => set({ timeoutMs })}
              />
            )}
          </Field>
          <Field label={f.retry}>
            {(id) => (
              <NumberInput
                id={id}
                min={1}
                max={100}
                value={d.retry.attempts}
                onChange={(attempts) => set({ retry: { ...d.retry, attempts } })}
              />
            )}
          </Field>
          <Field label={f.retryDelay}>
            {(id) => (
              <NumberInput
                id={id}
                max={600_000}
                value={d.retry.delayMs}
                onChange={(delayMs) => set({ retry: { ...d.retry, delayMs } })}
              />
            )}
          </Field>
          <Field label={f.backoff}>
            {(id) => (
              <NumberInput
                id={id}
                integer={false}
                min={1}
                max={10}
                value={d.retry.backoff}
                onChange={(backoff) => set({ retry: { ...d.retry, backoff } })}
              />
            )}
          </Field>
          <Field label={f.poll}>
            {(id) => (
              <NumberInput
                id={id}
                max={3_600_000}
                value={d.poll.timeoutMs}
                onChange={(timeoutMs) => set({ poll: { ...d.poll, timeoutMs } })}
              />
            )}
          </Field>
          <Field label={f.pollInterval}>
            {(id) => (
              <NumberInput
                id={id}
                min={10}
                max={600_000}
                value={d.poll.intervalMs}
                onChange={(intervalMs) => set({ poll: { ...d.poll, intervalMs } })}
              />
            )}
          </Field>
        </div>
      </Section>
      <SaveAs value={d.saveAs} onChange={(saveAs) => set({ saveAs })} />
    </>
  );
}

function FaultForm({
  node,
  defs,
  set,
}: {
  node: NodeOf<'fault'>;
  defs: Defs;
  set: (c: Record<string, unknown>) => void;
}) {
  const { t } = useLocale();
  const f = t.form;
  const d = node.data;
  const s = d.spec ?? FaultSpec.parse({ kind: 'delay' });
  const spec = (changes: Partial<FaultSpec>) => set({ spec: { ...s, ...changes } });
  return (
    <>
      <ChannelField label={f.channel} value={d.channelId} defs={defs} onChange={(channelId) => set({ channelId })} />
      <Field label={f.faultAction}>
        {(id) => (
          <Select
            id={id}
            value={d.action}
            onChange={(action) => set({ action, ...(action === 'inject' && !d.spec ? { spec: s } : {}) })}
            options={[
              { value: 'inject', label: f.inject },
              { value: 'clear', label: f.clear },
            ]}
          />
        )}
      </Field>
      {d.action === 'inject' && (
        <div className="grid grid-cols-2 gap-3">
          <Field label={f.faultKind}>
            {(id) => (
              <Select
                id={id}
                value={s.kind}
                onChange={(kind) => spec({ kind: kind as FaultSpec['kind'] })}
                options={FAULT_KINDS.map((k) => ({ value: k, label: t.fault[k] }))}
              />
            )}
          </Field>
          {s.kind !== 'disconnect' && (
            <Field label={f.direction}>
              {(id) => (
                <Select
                  id={id}
                  value={s.direction}
                  onChange={(direction) => spec({ direction: direction as 'in' })}
                  options={[
                    { value: 'both', label: f.dirBoth },
                    { value: 'in', label: f.dirIn },
                    { value: 'out', label: f.dirOut },
                  ]}
                />
              )}
            </Field>
          )}
          {(s.kind === 'delay' || s.kind === 'disconnect') && (
            <Field label={f.ms}>
              {(id) => <NumberInput id={id} max={600_000} value={s.ms} onChange={(ms) => spec({ ms })} />}
            </Field>
          )}
          {s.kind === 'delay' && (
            <Field label={f.jitter}>
              {(id) => (
                <NumberInput id={id} max={600_000} value={s.jitterMs} onChange={(jitterMs) => spec({ jitterMs })} />
              )}
            </Field>
          )}
          {s.kind === 'duplicate' && (
            <Field label={f.copies}>
              {(id) => (
                <NumberInput id={id} min={1} max={100} value={s.copies} onChange={(copies) => spec({ copies })} />
              )}
            </Field>
          )}
          {s.kind === 'error' && (
            <Field label={f.status}>
              {(id) => (
                <Input id={id} value={s.status} maxLength={20} onChange={(e) => spec({ status: e.target.value })} />
              )}
            </Field>
          )}
          {s.kind === 'corrupt' && (
            <>
              <Field label={f.corruptMode}>
                {(id) => (
                  <Select
                    id={id}
                    value={s.corruptMode}
                    onChange={(m) => spec({ corruptMode: m as 'field' })}
                    options={(['garble', 'truncate', 'field'] as const).map((m) => ({ value: m, label: t.fault[m] }))}
                  />
                )}
              </Field>
              {s.corruptMode === 'field' && (
                <>
                  <Field label={f.field}>
                    {(id) => <Input id={id} value={s.field} onChange={(e) => spec({ field: e.target.value })} />}
                  </Field>
                  <Field label={f.newValue}>
                    {(id) => <Input id={id} value={s.value} onChange={(e) => spec({ value: e.target.value })} />}
                  </Field>
                </>
              )}
            </>
          )}
          {s.kind !== 'disconnect' && (
            <>
              <Field label={f.probability}>
                {(id) => (
                  <NumberInput
                    id={id}
                    integer={false}
                    max={1}
                    value={s.probability}
                    onChange={(probability) => spec({ probability })}
                  />
                )}
              </Field>
              <Field label={f.limit}>
                {(id) => <NumberInput id={id} value={s.limit} onChange={(limit) => spec({ limit })} />}
              </Field>
            </>
          )}
        </div>
      )}
    </>
  );
}

function ChannelField({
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
    <Field label={label}>
      {(id) => (
        <Select
          id={id}
          value={value === UNSET ? '' : value}
          placeholder={t.form.chooseChannel}
          onChange={onChange}
          options={defs.channelOptions}
        />
      )}
    </Field>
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
    <Field label={label}>
      {(id) => (
        <Select
          id={id}
          value={value ?? ''}
          onChange={(v) => onChange(v || null)}
          options={[{ value: '', label: t.common.none }, ...defs.schemas.map((s) => ({ value: s.id, label: s.name }))]}
        />
      )}
    </Field>
  );
}
function SaveAs({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t } = useLocale();
  return (
    <Field label={t.form.saveAs}>
      {(id) => (
        <Input
          id={id}
          className="font-mono text-xs"
          value={value}
          maxLength={60}
          placeholder="order"
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </Field>
  );
}

/** Placeholders stand for a value inside or outside quotes, so a digit fits both. */
function looksLikeJson(text: string): boolean {
  if (text.trim() === '') return true;
  try {
    JSON.parse(text.replace(/\{\{[^{}]*\}\}/g, '0'));
    return true;
  } catch {
    return false;
  }
}
