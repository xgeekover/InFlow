import { outputsOf } from '../../../core/graph.ts';
import type { FlowGraph } from '../../../shared/model.ts';

const LANE = 260;
const STEP = 130;

/** Top to bottom by distance from the start; each extra branch opens a new lane to the right. */
export function autoLayout(graph: FlowGraph): FlowGraph {
  const kinds = new Map(graph.nodes.map((n) => [n.id, n.kind]));
  const next = (id: string) =>
    outputsOf(kinds.get(id)!).flatMap((h) =>
      graph.edges.filter((e) => e.source === id && e.handle === h && kinds.has(e.target)).map((e) => e.target),
    );
  const roots = [...graph.nodes.filter((n) => n.kind === 'start' || n.kind === 'source'), ...graph.nodes].map(
    (n) => n.id,
  );

  // Depth first, dropping edges that go back, then longest path in that order.
  const order: string[] = [];
  const state = new Map<string, 'open' | 'done'>();
  const forward = new Map<string, string[]>();
  const visit = (root: string) => {
    if (state.has(root)) return;
    const stack = [{ id: root, rest: next(root) }];
    state.set(root, 'open');
    while (stack.length > 0) {
      const top = stack.at(-1)!;
      const target = top.rest.shift();
      if (target === undefined) {
        state.set(top.id, 'done');
        order.unshift(top.id);
        stack.pop();
        continue;
      }
      if (state.get(target) === 'open') continue;
      forward.set(top.id, [...(forward.get(top.id) ?? []), target]);
      if (!state.has(target)) {
        state.set(target, 'open');
        stack.push({ id: target, rest: next(target) });
      }
    }
  };
  for (const id of roots) visit(id);

  const step = new Map(order.map((id) => [id, 0]));
  for (const id of order) for (const t of forward.get(id) ?? []) step.set(t, Math.max(step.get(t)!, step.get(id)! + 1));
  const lane = new Map<string, number>();
  const taken = new Set<string>();
  for (const id of order) {
    const y = step.get(id)!;
    let x = lane.get(id) ?? 0;
    while (taken.has(`${x},${y}`)) x++;
    taken.add(`${x},${y}`);
    lane.set(id, x);
    (forward.get(id) ?? []).forEach((t, i) => {
      if (!lane.has(t)) lane.set(t, x + i);
    });
  }
  return { ...graph, nodes: graph.nodes.map((n) => ({ ...n, x: lane.get(n.id)! * LANE, y: step.get(n.id)! * STEP })) };
}
