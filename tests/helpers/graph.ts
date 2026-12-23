import { FlowGraph, type NodeKind, Scenario } from '../../src/shared/model.ts';

type NodeSpec = [
  kind: NodeKind,
  data?: Record<string, unknown>,
  extra?: { continueOnFail?: boolean; repeatable?: boolean; label?: string },
];

/** `edges` are written as `a>b`, or `c:true>b` to leave from a named output. */
export function graph(nodes: Record<string, NodeSpec>, edges: string[]): FlowGraph {
  return FlowGraph.parse({
    nodes: Object.entries(nodes).map(([id, [kind, data = {}, extra = {}]]) => ({
      id,
      kind,
      data,
      label: id,
      ...extra,
    })),
    edges: edges.map((e, i) => {
      const [from, target] = e.split('>') as [string, string];
      const [source, handle = 'out'] = from.split(':') as [string, string?];
      return { id: `e${i}`, source, target, handle };
    }),
  });
}
/** start > a > b > … > end */
export function chain(nodes: Record<string, NodeSpec>): FlowGraph {
  const ids = ['start', ...Object.keys(nodes), 'end'];
  return graph(
    { start: ['start'], ...nodes, end: ['end'] },
    ids.slice(1).map((id, i) => `${ids[i]}>${id}`),
  );
}
export function scenario(g: FlowGraph, extra: Partial<Scenario> = {}): Scenario {
  return Scenario.parse({ id: 'sc', name: 'test', graph: g, ...extra });
}
