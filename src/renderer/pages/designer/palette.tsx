import { useLocale } from '@/i18n/index.tsx';
import { cn } from '@/lib/utils.ts';
import type { GraphType, NodeKind } from '../../../shared/model.ts';
import { NODE_ICONS, NODE_TINT } from './step-node.tsx';

type Group =
  'groupWork' | 'groupCheck' | 'groupFlow' | 'groupData' | 'groupEngine' | 'groupIn' | 'groupProcess' | 'groupOut';
const GROUPS: Record<GraphType, [Group, NodeKind[]][]> = {
  scenario: [
    ['groupWork', ['action', 'expect', 'fault', 'file']],
    ['groupEngine', ['workflow', 'pipeline', 'line', 'load']],
    ['groupCheck', ['assert', 'verify']],
    ['groupFlow', ['condition', 'loop', 'fork', 'join', 'delay', 'start', 'end']],
    ['groupData', ['map', 'set']],
  ],
  workflow: [
    ['groupWork', ['action', 'file', 'workflow']],
    ['groupData', ['map', 'set', 'assert']],
    ['groupFlow', ['condition', 'loop', 'fork', 'join', 'delay', 'start', 'end']],
  ],
  pipeline: [
    ['groupIn', ['source']],
    ['groupProcess', ['filter', 'transform', 'route', 'dedupe', 'window', 'throttle']],
    ['groupOut', ['sink', 'trigger']],
  ],
};
export const DRAG_TYPE = 'application/x-flowcraft-node';

export function Palette({
  type,
  onAdd,
  disabled,
}: {
  type: GraphType;
  onAdd: (kind: NodeKind) => void;
  disabled: (kind: NodeKind) => boolean;
}) {
  const { t } = useLocale();
  return (
    <div className="flex w-40 shrink-0 flex-col gap-3 overflow-auto border-r bg-surface p-2" data-testid="palette">
      {GROUPS[type].map(([group, kinds]) => (
        <div key={group} className="grid gap-0.5">
          <div className="px-2 pb-0.5 text-muted-foreground text-xs">{t.node[group]}</div>
          {kinds.map((kind) => {
            const Icon = NODE_ICONS[kind];
            return (
              <button
                key={kind}
                type="button"
                data-testid={`add-${kind}`}
                disabled={disabled(kind)}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData(DRAG_TYPE, kind);
                  e.dataTransfer.effectAllowed = 'copy';
                }}
                onClick={() => onAdd(kind)}
                className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
              >
                <Icon className={cn('size-4 shrink-0', NODE_TINT[kind])} />
                <span className="min-w-0">{t.node[kind]}</span>
              </button>
            );
          })}
        </div>
      ))}
      <p className="px-2 text-muted-foreground text-xs">{t.designer.dragHint}</p>
    </div>
  );
}
