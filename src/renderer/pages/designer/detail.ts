import { useLocale } from '@/i18n/index.tsx';
import type { Defs } from '@/lib/definitions.ts';
import { useEntities } from '@/lib/queries.ts';
import { duration } from '@/lib/utils.ts';
import type { Condition, FlowNode } from '../../../shared/model.ts';

/** One line under the title that says what the step does. */
export function useDetail(defs: Defs) {
  const { t } = useLocale();
  const workflows = useEntities('workflows').items;
  const pipelines = useEntities('pipelines').items;
  const lines = useEntities('lines').items;
  const loads = useEntities('loadTests').items;
  const f = t.form;
  const channel = (id: string) => defs.channel(id)?.name ?? f.chooseChannel;
  const named = (list: { id: string; name: string }[], id: string, missing: string) =>
    list.find((x) => x.id === id)?.name ?? missing;
  const join = (...parts: string[]) => parts.filter(Boolean).join(' · ');
  const say = (a: Pick<Condition, 'left' | 'op' | 'right'>) => `${a.left} ${t.op[a.op]} ${a.right}`;
  return (n: FlowNode): string => {
    switch (n.kind) {
      case 'action':
        return join(channel(n.data.channelId), n.data.address || n.data.operation);
      case 'expect':
        return join(channel(n.data.channelId), n.data.count > 1 ? `×${n.data.count}` : '', n.data.address);
      case 'fault':
        return join(
          channel(n.data.channelId),
          n.data.action === 'clear' ? f.clear : n.data.spec ? t.fault[n.data.spec.kind] : '',
        );
      case 'verify':
        return `${channel(n.data.fromChannelId)} → ${channel(n.data.toChannelId)}`;
      case 'assert':
        return n.data.assertions.map((a) => a.name || say(a)).join(', ');
      case 'condition':
      case 'filter':
      case 'route':
        return n.data.when.items.map(say).join(', ');
      case 'map':
        return defs.mappings.find((m) => m.id === n.data.mappingId)?.name ?? '';
      case 'set':
        return Object.keys(n.data.values).join(', ');
      case 'delay':
        return duration(n.data.ms);
      case 'loop':
        return n.data.kind === 'count'
          ? `×${n.data.count}${n.data.concurrency > 1 ? ` (${n.data.concurrency})` : ''}`
          : n.data.kind === 'each'
            ? n.data.list
            : f.loopWhile;
      case 'file':
        return join(f[`file_${n.data.operation}`], n.data.path);
      case 'workflow':
      case 'trigger':
        return named(workflows, n.data.workflowId, f.chooseWorkflow);
      case 'pipeline':
        return join(f[`act_${n.data.action}`], named(pipelines, n.data.pipelineId, f.choosePipeline));
      case 'line':
        return join(f[`act_${n.data.action}`], named(lines, n.data.lineId, f.chooseLine));
      case 'load':
        return named(loads, n.data.loadTestId, f.chooseLoad);
      case 'source':
      case 'sink':
        return join(channel(n.data.channelId), n.data.address);
      case 'transform':
        return defs.mappings.find((m) => m.id === n.data.mappingId)?.name ?? n.data.template.slice(0, 100);
      case 'dedupe':
        return n.data.key;
      case 'window':
        return join(n.data.by === 'time' ? duration(n.data.ms) : `×${n.data.count}`, n.data.key);
      case 'throttle':
        return `${n.data.perSecond.toLocaleString()}/s`;
      default:
        return '';
    }
  };
}
