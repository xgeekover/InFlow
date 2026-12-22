import type { ReactNode } from 'react';
import { Assertions } from '@/components/conditions.tsx';
import { KeyValues } from '@/components/key-values.tsx';
import { Textarea } from '@/components/ui/input.tsx';
import { Field, Section, Toggle } from '@/components/ui/misc.tsx';
import { useLocale } from '@/i18n/index.tsx';
import type { Defs } from '@/lib/definitions.ts';
import { useEntities } from '@/lib/queries.ts';
import { FaultSpec, FILE_OPERATIONS, type NodeOf } from '../../../shared/model.ts';
import { FaultFields, NumberField, PickField, SaveAs, type SetData, TextField } from './fields.tsx';

export function FileForm({ node, set }: { node: NodeOf<'file'>; set: SetData }) {
  const { t } = useLocale();
  const f = t.form;
  const d = node.data;
  const holds = d.operation === 'read' || d.operation === 'write' || d.operation === 'append';
  return (
    <>
      <PickField
        label={f.fileOperation}
        value={d.operation}
        onChange={(operation) => set({ operation })}
        options={FILE_OPERATIONS.map((o) => ({ value: o, label: f[`file_${o}`] }))}
      />
      <TextField
        label={f.filePath}
        value={d.path}
        onChange={(path) => set({ path })}
        placeholder="out/{{$now yyyyMMdd}}.csv"
      />
      {(d.operation === 'copy' || d.operation === 'move') && (
        <TextField label={f.fileTarget} value={d.target} onChange={(target) => set({ target })} />
      )}
      {holds && (
        <div className="grid grid-cols-2 gap-3">
          <PickField
            label={f.fileFormat}
            value={d.format}
            onChange={(format) => set({ format })}
            options={[
              { value: 'csv', label: 'CSV' },
              { value: 'xlsx', label: 'Excel' },
              { value: 'json', label: 'JSON' },
              { value: 'text', label: 'Text' },
            ]}
          />
          {d.format !== 'xlsx' && (
            <PickField
              label={f.fileEncoding}
              value={d.encoding}
              onChange={(encoding) => set({ encoding })}
              options={[
                { value: 'utf8', label: 'UTF-8' },
                { value: 'utf8bom', label: 'UTF-8 (BOM)' },
                { value: 'euc-kr', label: 'EUC-KR' },
              ]}
            />
          )}
          {d.format === 'csv' && (
            <TextField
              label={f.delimiter}
              value={d.delimiter}
              maxLength={4}
              onChange={(delimiter) => delimiter && set({ delimiter })}
            />
          )}
        </div>
      )}
      {holds && (d.format === 'csv' || d.format === 'xlsx') && (
        <Toggle label={f.fileHeader} checked={d.header} onChange={(header) => set({ header })} />
      )}
      {(d.operation === 'write' || d.operation === 'append') && (
        <Field label={f.fileContent}>
          {(id) => <Textarea id={id} rows={5} value={d.content} onChange={(e) => set({ content: e.target.value })} />}
        </Field>
      )}
      <SaveAs value={d.saveAs} onChange={(saveAs) => set({ saveAs })} />
    </>
  );
}

function Checks({
  children,
  node,
  set,
}: {
  children?: ReactNode;
  node: NodeOf<'pipeline' | 'line' | 'load' | 'workflow'>;
  set: SetData;
}) {
  const { t } = useLocale();
  return (
    <>
      <Section title={t.form.assertions}>
        {children}
        <Assertions value={node.data.assertions} onChange={(assertions) => set({ assertions })} />
      </Section>
      <SaveAs value={node.data.saveAs} onChange={(saveAs) => set({ saveAs })} />
    </>
  );
}

export function WorkflowForm({ node, set, own }: { node: NodeOf<'workflow'>; set: SetData; own: string }) {
  const { t } = useLocale();
  const { items } = useEntities('workflows');
  const d = node.data;
  return (
    <>
      <PickField
        label={t.node.workflow}
        value={d.workflowId}
        placeholder={t.form.chooseWorkflow}
        onChange={(workflowId) => set({ workflowId })}
        options={items.filter((w) => w.id !== own).map((w) => ({ value: w.id, label: w.name }))}
      />
      <Section title={t.form.workflowInput}>
        <KeyValues value={d.input} onChange={(input) => set({ input })} valuePlaceholder="{{last.payload.id}}" />
      </Section>
      <Toggle label={t.form.waitResult} checked={d.wait} onChange={(wait) => set({ wait })} />
      {d.wait && (
        <>
          <NumberField
            label={t.form.timeout}
            min={1}
            max={86_400_000}
            value={d.timeoutMs}
            onChange={(timeoutMs) => set({ timeoutMs })}
          />
          <Checks node={node} set={set} />
        </>
      )}
    </>
  );
}

const PIPELINE_ACTIONS = ['start', 'check', 'drain', 'fault', 'clear', 'crash', 'stop'] as const;
export function PipelineForm({ node, set, defs }: { node: NodeOf<'pipeline'>; set: SetData; defs: Defs }) {
  const { t } = useLocale();
  const { items } = useEntities('pipelines');
  const d = node.data;
  const ends = items
    .find((p) => p.id === d.pipelineId)
    ?.graph.nodes.filter((n) => n.kind === 'source' || n.kind === 'sink');
  const nameOf = (n: NonNullable<typeof ends>[number]) =>
    n.label || `${t.node[n.kind]} · ${'channelId' in n.data ? (defs.channel(n.data.channelId)?.name ?? '') : ''}`;
  return (
    <>
      <PickField
        label={t.nav.pipeline}
        value={d.pipelineId}
        placeholder={t.form.choosePipeline}
        onChange={(pipelineId) => set({ pipelineId, targetNodeId: '' })}
        options={items.map((p) => ({ value: p.id, label: p.name }))}
      />
      <PickField
        label={t.form.faultAction}
        value={d.action}
        onChange={(action) =>
          set({
            action,
            ...(action === 'fault' && !d.spec ? { spec: FaultSpec.parse({ kind: 'disconnect', ms: 3000 }) } : {}),
          })
        }
        options={PIPELINE_ACTIONS.map((a) => ({ value: a, label: t.form[`act_${a}`] }))}
      />
      {(d.action === 'fault' || d.action === 'clear') && (
        <PickField
          label={t.form.targetNode}
          value={d.targetNodeId}
          onChange={(targetNodeId) => set({ targetNodeId })}
          options={[
            ...(d.action === 'clear' ? [{ value: '', label: t.form.allNodes }] : []),
            ...(ends ?? []).map((n) => ({ value: n.id, label: nameOf(n) })),
          ]}
        />
      )}
      {d.action === 'fault' && <FaultFields value={d.spec} onChange={(spec) => set({ spec })} />}
      <NumberField
        label={t.form.timeout}
        min={1}
        max={3_600_000}
        value={d.timeoutMs}
        onChange={(timeoutMs) => set({ timeoutMs })}
      />
      <Checks node={node} set={set}>
        <p className="text-muted-foreground text-xs">{t.form.figuresHint}</p>
      </Checks>
    </>
  );
}

const LINE_ACTIONS = ['start', 'check', 'wait', 'stop'] as const;
export function LineForm({ node, set }: { node: NodeOf<'line'>; set: SetData }) {
  const { t } = useLocale();
  const { items } = useEntities('lines');
  const d = node.data;
  return (
    <>
      <PickField
        label={t.nav.lines}
        value={d.lineId}
        placeholder={t.form.chooseLine}
        onChange={(lineId) => set({ lineId })}
        options={items.map((l) => ({ value: l.id, label: l.name }))}
      />
      <PickField
        label={t.form.faultAction}
        value={d.action}
        onChange={(action) => set({ action })}
        options={LINE_ACTIONS.map((a) => ({ value: a, label: t.form[`act_${a}`] }))}
      />
      {d.action === 'wait' && (
        <NumberField
          label={t.form.timeout}
          min={1}
          max={86_400_000}
          value={d.timeoutMs}
          onChange={(timeoutMs) => set({ timeoutMs })}
        />
      )}
      <Checks node={node} set={set}>
        <p className="text-muted-foreground text-xs">{t.form.figuresHint}</p>
      </Checks>
    </>
  );
}

export function LoadForm({ node, set }: { node: NodeOf<'load'>; set: SetData }) {
  const { t } = useLocale();
  const { items } = useEntities('loadTests');
  return (
    <>
      <PickField
        label={t.nav.loads}
        value={node.data.loadTestId}
        placeholder={t.form.chooseLoad}
        onChange={(loadTestId) => set({ loadTestId })}
        options={items.map((l) => ({ value: l.id, label: l.name }))}
      />
      <Checks node={node} set={set}>
        <p className="text-muted-foreground text-xs">{t.form.figuresHint}</p>
      </Checks>
    </>
  );
}
