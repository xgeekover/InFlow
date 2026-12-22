import { Handle, type Node, type NodeProps, Position } from '@xyflow/react';
import {
  ArrowLeftRight,
  CheckCheck,
  CircleStop,
  Clock,
  Flag,
  GitBranch,
  ListChecks,
  type LucideIcon,
  MailSearch,
  Merge,
  Play,
  Repeat,
  Send,
  Split,
  Variable,
  Zap,
} from 'lucide-react';
import { memo } from 'react';
import { useLocale } from '@/i18n/index.tsx';
import { cn, duration } from '@/lib/utils.ts';
import { OUTPUTS } from '../../../core/graph.ts';
import type { NodeProgress } from '../../../shared/ipc.ts';
import type { FlowNode, NodeKind } from '../../../shared/model.ts';

export const NODE_ICONS: Record<NodeKind, LucideIcon> = {
  start: Play,
  end: CircleStop,
  action: Send,
  expect: MailSearch,
  assert: CheckCheck,
  map: ArrowLeftRight,
  set: Variable,
  delay: Clock,
  fault: Zap,
  verify: ListChecks,
  condition: GitBranch,
  fork: Split,
  join: Merge,
  loop: Repeat,
};
export const NODE_TINT: Record<NodeKind, string> = {
  start: 'text-muted-foreground',
  end: 'text-muted-foreground',
  action: 'text-primary',
  expect: 'text-primary',
  assert: 'text-ok',
  verify: 'text-ok',
  map: 'text-busy',
  set: 'text-busy',
  delay: 'text-muted-foreground',
  fault: 'text-bad',
  condition: 'text-warn',
  fork: 'text-warn',
  join: 'text-warn',
  loop: 'text-warn',
};

export type StepData = {
  node: FlowNode;
  detail: string;
  issue: 'error' | 'warning' | null;
  progress: NodeProgress | null;
  [key: string]: unknown;
};
export type StepNodeType = Node<StepData, 'step'>;

export const StepNode = memo(function StepNode({ data, selected }: NodeProps<StepNodeType>) {
  const { t } = useLocale();
  const { node, detail, issue, progress: p } = data;
  const Icon = NODE_ICONS[node.kind];
  const outputs = OUTPUTS[node.kind];
  const state = !p
    ? null
    : p.running > 0
      ? 'busy'
      : p.failed > 0
        ? 'bad'
        : p.passed > 0
          ? 'ok'
          : p.skipped > 0
            ? 'skipped'
            : null;
  const done = p ? p.passed + p.failed + p.skipped : 0;
  return (
    <div
      data-testid={`node-${node.kind}`}
      data-state={state ?? 'idle'}
      className={cn(
        'w-52 rounded-md border-2 bg-surface shadow-sm transition-colors',
        selected
          ? 'border-primary'
          : issue === 'error'
            ? 'border-bad'
            : issue === 'warning'
              ? 'border-warn'
              : 'border-border',
        state === 'busy' && 'border-busy',
        state === 'bad' && 'border-bad',
        state === 'ok' && !selected && 'border-ok',
      )}
    >
      {node.kind !== 'start' && <Handle type="target" position={Position.Top} />}
      <div className="flex items-start gap-2 px-3 py-2">
        <Icon className={cn('mt-0.5 size-4 shrink-0', NODE_TINT[node.kind])} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-sm">{node.label || t.node[node.kind]}</div>
          {detail && <div className="truncate text-muted-foreground text-xs">{detail}</div>}
        </div>
        {issue && (
          <Flag
            aria-label={issue === 'error' ? t.designer.errors : t.designer.warnings}
            className={cn('size-3.5 shrink-0', issue === 'error' ? 'text-bad' : 'text-warn')}
          />
        )}
      </div>
      {p && state && (
        <div
          className={cn(
            'flex justify-between gap-2 border-t px-3 py-1 font-mono text-[11px] tabular-nums',
            state === 'busy' && 'text-busy',
            state === 'bad' && 'text-bad',
            state === 'ok' && 'text-ok',
            state === 'skipped' && 'text-muted-foreground',
          )}
        >
          <span className="truncate">
            {state === 'busy'
              ? done > 0
                ? `${done} …`
                : t.runs.status.running
              : state === 'skipped'
                ? t.runs.status.skipped
                : p.failed > 0
                  ? `${t.runs.status.failed} ${p.failed}/${done}`
                  : done > 1
                    ? `${t.runs.status.passed} ${done}`
                    : t.runs.status.passed}
          </span>
          {state !== 'busy' && <span>{duration(p.lastMs)}</span>}
        </div>
      )}
      {outputs.map((h, i) => (
        <Handle
          key={h}
          id={h}
          type="source"
          position={Position.Bottom}
          style={outputs.length > 1 ? { left: `${i === 0 ? 25 : 75}%` } : undefined}
        >
          {h !== 'out' && (
            <span className="pointer-events-none absolute top-2.5 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-background px-1 text-[11px] text-muted-foreground">
              {t.handle[h as 'true']}
            </span>
          )}
        </Handle>
      ))}
    </div>
  );
});
