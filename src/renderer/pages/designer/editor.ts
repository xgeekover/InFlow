import { useCallback, useMemo, useState } from 'react';
import { newId } from '@/lib/utils.ts';
import { OUTPUTS } from '../../../core/graph.ts';
import type { AdapterManifest } from '../../../core/port.ts';
import { type Channel, type FlowEdge, FlowNode, type NodeKind, Scenario } from '../../../shared/model.ts';

/** Stands in for a choice the user has not made yet; validation reports it. */
export const UNSET = 'unset';

interface History {
  past: Scenario[];
  now: Scenario;
  future: Scenario[];
  /** Edits with the same tag within a second are one undo step. */
  tag: string;
  at: number;
}
const LIMIT = 100;

export function useScenarioEditor(initial: Scenario) {
  const [h, setH] = useState<History>({ past: [], now: initial, future: [], tag: '', at: 0 });
  const change = useCallback((make: (s: Scenario) => Scenario, tag = '') => {
    const at = Date.now();
    setH((x) => {
      const now = make(x.now);
      if (now === x.now) return x;
      const joined = tag !== '' && tag === x.tag && at - x.at < 1000;
      return { past: joined ? x.past : [...x.past.slice(1 - LIMIT), x.now], now, future: [], tag, at };
    });
  }, []);
  const undo = useCallback(
    () =>
      setH((x) =>
        x.past.length === 0
          ? x
          : { past: x.past.slice(0, -1), now: x.past.at(-1)!, future: [x.now, ...x.future], tag: '', at: 0 },
      ),
    [],
  );
  const redo = useCallback(
    () =>
      setH((x) =>
        x.future.length === 0
          ? x
          : { past: [...x.past, x.now], now: x.future[0]!, future: x.future.slice(1), tag: '', at: 0 },
      ),
    [],
  );
  return useMemo(
    () => ({ scenario: h.now, change, undo, redo, canUndo: h.past.length > 0, canRedo: h.future.length > 0 }),
    [h, change, undo, redo],
  );
}

export function emptyScenario(name: string): Scenario {
  return Scenario.parse({
    id: newId(),
    name,
    graph: {
      nodes: [
        { id: 'start', kind: 'start', data: {} },
        { id: 'end', kind: 'end', y: 130, data: {} },
      ],
      edges: [{ id: newId(), source: 'start', target: 'end' }],
    },
  });
}

/** A usable node with sensible defaults, pointing at the channel the user was just working with. */
export function makeNode(
  kind: NodeKind,
  x: number,
  y: number,
  channel: Channel | undefined,
  manifests: AdapterManifest[],
): FlowNode {
  const channelId = channel?.id ?? UNSET;
  const manifest = manifests.find((m) => m.protocol === channel?.protocol);
  const data: Partial<Record<NodeKind, object>> = {
    action: { channelId, operation: manifest?.operations.find((o) => o.actors.includes('peer'))?.name ?? UNSET },
    expect: { channelId },
    fault: { channelId, spec: { kind: 'delay', ms: 1000 } },
    map: { mappingId: UNSET },
    verify: { fromChannelId: channelId, toChannelId: channelId },
    assert: { assertions: [{ left: 'last.status', op: 'eq', right: '' }] },
    condition: { when: { items: [{ left: 'last.status', op: 'eq', right: '' }] } },
    loop: { count: 10 },
    file: { path: '{{$now yyyyMMdd}}.csv' },
    workflow: { workflowId: UNSET },
    pipeline: { pipelineId: UNSET },
    line: { lineId: UNSET },
    load: { loadTestId: UNSET },
    source: { channelId },
    filter: { when: { items: [{ left: 'payload.', op: 'exists', right: '' }] } },
    route: { when: { items: [{ left: 'payload.', op: 'eq', right: '' }] } },
    dedupe: { key: 'payload.id' },
    sink: { channelId, operation: manifest?.operations.find((o) => o.actors.includes('peer'))?.name ?? UNSET },
    trigger: { workflowId: UNSET },
  };
  return FlowNode.parse({ id: newId(), kind, x, y, data: data[kind] ?? {} });
}

export function addNode(s: Scenario, node: FlowNode, after: string | null): Scenario {
  const edges = [...s.graph.edges];
  const source = s.graph.nodes.find((n) => n.id === after);
  if (source && node.kind !== 'start') {
    const outputs = OUTPUTS[source.kind];
    const free = outputs.find(
      (handle) => source.kind === 'fork' || !edges.some((e) => e.source === source.id && e.handle === handle),
    );
    if (free) edges.push(edgeOf(source.id, node.id, free));
    else if (outputs.length === 1) {
      // The only output is in use: step in between.
      const at = edges.findIndex((e) => e.source === source.id);
      const old = edges[at]!;
      const out = OUTPUTS[node.kind].at(-1);
      edges.splice(at, 1, edgeOf(source.id, node.id, old.handle), ...(out ? [edgeOf(node.id, old.target, out)] : []));
    }
  }
  return { ...s, graph: { nodes: [...s.graph.nodes, node], edges } };
}
const edgeOf = (source: string, target: string, handle: string): FlowEdge => ({ id: newId(), source, target, handle });

/** One output leads to one place, except a fork, so a new line replaces the old one. */
export function connect(s: Scenario, source: string, target: string, handle: string): Scenario {
  const from = s.graph.nodes.find((n) => n.id === source);
  const to = s.graph.nodes.find((n) => n.id === target);
  if (!from || !to || to.kind === 'start' || source === target || !OUTPUTS[from.kind].includes(handle)) return s;
  if (s.graph.edges.some((e) => e.source === source && e.target === target && e.handle === handle)) return s;
  const kept =
    from.kind === 'fork' ? s.graph.edges : s.graph.edges.filter((e) => e.source !== source || e.handle !== handle);
  return { ...s, graph: { ...s.graph, edges: [...kept, edgeOf(source, target, handle)] } };
}

export function removeParts(s: Scenario, nodeIds: string[], edgeIds: string[]): Scenario {
  if (nodeIds.length === 0 && edgeIds.length === 0) return s;
  const nodes = new Set(nodeIds);
  let edges = s.graph.edges.filter((e) => !edgeIds.includes(e.id));
  // Removing one plain step joins its neighbours, so the flow does not fall apart.
  for (const id of nodes) {
    const node = s.graph.nodes.find((n) => n.id === id);
    if (!node) continue;
    const out = edges.filter((e) => e.source === id);
    if (OUTPUTS[node.kind].length === 1 && node.kind !== 'fork' && out.length === 1 && !nodes.has(out[0]!.target))
      edges = edges.map((e) => (e.target === id && !nodes.has(e.source) ? { ...e, target: out[0]!.target } : e));
    edges = edges.filter((e) => e.source !== id && e.target !== id);
  }
  return { ...s, graph: { nodes: s.graph.nodes.filter((n) => !nodes.has(n.id)), edges } };
}

export function duplicateNodes(s: Scenario, ids: string[]): { next: Scenario; ids: string[] } {
  const map = new Map<string, string>(ids.map((id) => [id, newId()]));
  const nodes = s.graph.nodes
    .filter((n) => map.has(n.id) && n.kind !== 'start')
    .map((n) => ({ ...structuredClone(n), id: map.get(n.id)!, x: n.x + 260, y: n.y + 30 }));
  const made = new Set(nodes.map((n) => n.id));
  const edges = s.graph.edges
    .filter((e) => made.has(map.get(e.source) ?? '') && made.has(map.get(e.target) ?? ''))
    .map((e) => edgeOf(map.get(e.source)!, map.get(e.target)!, e.handle));
  return {
    next: { ...s, graph: { nodes: [...s.graph.nodes, ...nodes], edges: [...s.graph.edges, ...edges] } },
    ids: [...made],
  };
}
