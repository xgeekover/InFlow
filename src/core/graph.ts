import type { Definitions, Environment, FlowEdge, FlowGraph, FlowNode, Scenario } from '../shared/model.ts';
import { bindingOf } from './mode.ts';
import type { AdapterManifest } from './port.ts';

export interface GraphIssue {
  nodeId: string | null;
  severity: 'error' | 'warning';
  /** Key into the UI's message table. */
  code:
    | 'noStart'
    | 'manyStarts'
    | 'unreachable'
    | 'missingOutput'
    | 'manyOutputs'
    | 'unknownNode'
    | 'cycle'
    | 'forkNoJoin'
    | 'forkSplitJoin'
    | 'strayJoin'
    | 'loopNoReturn'
    | 'missingRef'
    | 'badOperation'
    | 'noConfig'
    | 'notObservable'
    | 'systemActorOnReal'
    | 'noSimulator'
    | 'faultSpecMissing';
  detail?: string;
}

export const OUTPUTS: Record<FlowNode['kind'], string[]> = {
  start: ['out'],
  end: [],
  action: ['out'],
  expect: ['out'],
  assert: ['out'],
  map: ['out'],
  set: ['out'],
  delay: ['out'],
  fault: ['out'],
  verify: ['out'],
  condition: ['true', 'false'],
  fork: ['out'],
  join: ['out'],
  loop: ['body', 'done'],
};

export class GraphIndex {
  readonly nodes: Map<string, FlowNode>;
  private readonly out = new Map<string, FlowEdge[]>();

  constructor(graph: FlowGraph) {
    this.nodes = new Map(graph.nodes.map((n) => [n.id, n]));
    for (const e of graph.edges) {
      const key = `${e.source}\u0000${e.handle}`;
      const list = this.out.get(key);
      if (list) list.push(e);
      else this.out.set(key, [e]);
    }
  }
  next(nodeId: string, handle = 'out'): string[] {
    return (this.out.get(`${nodeId}\u0000${handle}`) ?? []).map((e) => e.target);
  }
  start(): FlowNode | undefined {
    return [...this.nodes.values()].find((n) => n.kind === 'start');
  }
}

/** Where a branch comes to rest: the joins it reaches, the loops it returns to, or an end. */
interface Reach {
  joins: Set<string>;
  loops: Set<string>;
  ends: boolean;
}

export function validateGraph(graph: FlowGraph): GraphIssue[] {
  const issues: GraphIssue[] = [];
  const index = new GraphIndex(graph);
  const starts = graph.nodes.filter((n) => n.kind === 'start');
  if (starts.length === 0) issues.push({ nodeId: null, severity: 'error', code: 'noStart' });
  for (const extra of starts.slice(1)) issues.push({ nodeId: extra.id, severity: 'error', code: 'manyStarts' });
  for (const e of graph.edges) {
    const source = index.nodes.get(e.source);
    if (!source || !index.nodes.has(e.target) || !OUTPUTS[source.kind].includes(e.handle))
      issues.push({
        nodeId: source ? e.source : null,
        severity: 'error',
        code: 'unknownNode',
        detail: `${e.source} → ${e.target}`,
      });
  }
  for (const n of graph.nodes) {
    for (const handle of OUTPUTS[n.kind]) {
      const count = index.next(n.id, handle).length;
      if (count > 1 && n.kind !== 'fork')
        issues.push({ nodeId: n.id, severity: 'error', code: 'manyOutputs', detail: handle });
      if (count === 0 && n.kind === 'loop' && handle === 'body')
        issues.push({ nodeId: n.id, severity: 'error', code: 'missingOutput', detail: handle });
      if (count === 0 && n.kind === 'fork')
        issues.push({ nodeId: n.id, severity: 'error', code: 'missingOutput', detail: handle });
    }
  }
  if (issues.some((i) => i.severity === 'error')) return issues;

  // Walk exactly the way the runner does, so a graph that passes here can always be executed.
  const visited = new Set<string>();
  const memo = new Map<string, Reach>();
  const active = new Set<string>();
  const empty = (): Reach => ({ joins: new Set(), loops: new Set(), ends: false });
  const merge = (into: Reach, from: Reach) => {
    for (const j of from.joins) into.joins.add(j);
    for (const l of from.loops) into.loops.add(l);
    into.ends ||= from.ends;
  };

  const walk = (id: string | undefined, openLoops: string[]): Reach => {
    if (id === undefined) return { ...empty(), ends: true };
    if (openLoops.includes(id)) return { ...empty(), loops: new Set([id]) };
    const node = index.nodes.get(id)!;
    if (node.kind === 'join') {
      visited.add(id);
      return { ...empty(), joins: new Set([id]) };
    }
    const key = `${id}|${openLoops.join(',')}`;
    const known = memo.get(key);
    if (known) return known;
    if (active.has(id)) {
      issues.push({ nodeId: id, severity: 'error', code: 'cycle' });
      return { ...empty(), ends: true };
    }
    visited.add(id);
    active.add(id);
    const reach = empty();
    if (node.kind === 'end') reach.ends = true;
    else if (node.kind === 'condition') {
      merge(reach, walk(index.next(id, 'true')[0], openLoops));
      merge(reach, walk(index.next(id, 'false')[0], openLoops));
    } else if (node.kind === 'loop') {
      const body = walk(index.next(id, 'body')[0], [...openLoops, id]);
      if (!body.loops.has(id) || body.joins.size > 0)
        issues.push({ nodeId: id, severity: 'error', code: 'loopNoReturn' });
      for (const l of body.loops) if (l !== id) issues.push({ nodeId: id, severity: 'error', code: 'loopNoReturn' });
      merge(reach, walk(index.next(id, 'done')[0], openLoops));
    } else if (node.kind === 'fork') {
      const joins = new Set<string>();
      let stopped = false;
      for (const target of index.next(id)) {
        // A branch cannot leave the loop that contains the fork, so no loop is open for it.
        const branch = walk(target, openLoops);
        if (branch.loops.size > 0) issues.push({ nodeId: id, severity: 'error', code: 'forkNoJoin' });
        for (const j of branch.joins) joins.add(j);
        stopped ||= branch.ends;
      }
      if (joins.size > 1) issues.push({ nodeId: id, severity: 'error', code: 'forkSplitJoin' });
      else if (joins.size === 0) {
        reach.ends = true;
        if (openLoops.length > 0) issues.push({ nodeId: id, severity: 'error', code: 'forkNoJoin' });
      } else {
        if (stopped) issues.push({ nodeId: id, severity: 'warning', code: 'forkNoJoin' });
        merge(reach, walk(index.next([...joins][0]!)[0], openLoops));
      }
    } else merge(reach, walk(index.next(id)[0], openLoops));
    active.delete(id);
    memo.set(key, reach);
    return reach;
  };
  const top = walk(starts[0]!.id, []);
  for (const j of top.joins) issues.push({ nodeId: j, severity: 'error', code: 'strayJoin' });
  for (const n of graph.nodes)
    if (!visited.has(n.id)) issues.push({ nodeId: n.id, severity: 'warning', code: 'unreachable' });
  return dedupe(issues);
}

function dedupe(issues: GraphIssue[]): GraphIssue[] {
  const seen = new Set<string>();
  return issues.filter((i) => {
    const key = `${i.nodeId}|${i.code}|${i.detail ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Channels a scenario touches, including those named only by an interface. */
export function channelsOf(scenario: Scenario): Set<string> {
  const ids = new Set<string>();
  for (const n of scenario.graph.nodes) {
    if (n.kind === 'action' || n.kind === 'expect' || n.kind === 'fault') ids.add(n.data.channelId);
    if (n.kind === 'verify') {
      ids.add(n.data.fromChannelId);
      ids.add(n.data.toChannelId);
    }
  }
  return ids;
}

/** Structure plus everything that depends on definitions and on the chosen environment. */
export function validateScenario(
  scenario: Scenario,
  defs: Definitions,
  environment: Environment | null,
  manifests: AdapterManifest[],
): GraphIssue[] {
  const issues = validateGraph(scenario.graph);
  const byProtocol = new Map(manifests.map((m) => [m.protocol, m]));
  const channels = new Map(defs.channels.map((c) => [c.id, c]));
  const add = (nodeId: string, code: GraphIssue['code'], detail?: string, severity: GraphIssue['severity'] = 'error') =>
    issues.push({ nodeId, severity, code, ...(detail ? { detail } : {}) });

  const checkChannel = (nodeId: string, channelId: string) => {
    const channel = channels.get(channelId);
    const manifest = channel && byProtocol.get(channel.protocol);
    if (!channel || !manifest) {
      add(nodeId, 'missingRef', channel ? channel.protocol : 'channel');
      return null;
    }
    const binding = environment ? bindingOf(environment, channel.systemId) : null;
    if (binding === 'real' && !channel.realConfig) add(nodeId, 'noConfig', `${channel.name} (real)`);
    if (binding === 'virtual' && !channel.virtualConfig) add(nodeId, 'noConfig', `${channel.name} (virtual)`);
    return { channel, manifest, binding };
  };
  const checkObserved = (nodeId: string, channelId: string, side: 'received' | 'emitted' | 'sent') => {
    const found = checkChannel(nodeId, channelId);
    if (!found || side !== 'received') return;
    const { manifest, binding } = found;
    if (binding === 'real' && !manifest.sharedMedium) add(nodeId, 'notObservable', found.channel.name);
    if (binding === 'virtual' && manifest.simulator === 'none') add(nodeId, 'notObservable', found.channel.name);
  };

  for (const n of scenario.graph.nodes) {
    if (n.kind === 'action') {
      const found = checkChannel(n.id, n.data.channelId);
      if (!found) continue;
      const op = found.manifest.operations.find((o) => o.name === n.data.operation);
      if (!op?.actors.includes(n.data.actor)) add(n.id, 'badOperation', n.data.operation);
      if (n.data.actor === 'system') {
        if (found.binding === 'real') add(n.id, 'systemActorOnReal', found.channel.name, 'warning');
        if (found.manifest.simulator === 'none') add(n.id, 'noSimulator', found.channel.name);
      }
      if (n.data.responseSchemaId && !defs.schemas.some((s) => s.id === n.data.responseSchemaId))
        add(n.id, 'missingRef', 'schema');
    } else if (n.kind === 'expect') {
      checkObserved(n.id, n.data.channelId, n.data.observe);
      if (n.data.schemaId && !defs.schemas.some((s) => s.id === n.data.schemaId)) add(n.id, 'missingRef', 'schema');
    } else if (n.kind === 'verify') {
      checkObserved(n.id, n.data.fromChannelId, n.data.fromSide);
      checkObserved(n.id, n.data.toChannelId, n.data.toSide);
    } else if (n.kind === 'fault') {
      checkChannel(n.id, n.data.channelId);
      if (n.data.action === 'inject' && !n.data.spec) add(n.id, 'faultSpecMissing');
    } else if (n.kind === 'map') {
      if (!defs.mappings.some((m) => m.id === n.data.mappingId)) add(n.id, 'missingRef', 'mapping');
    }
  }
  return dedupe(issues);
}
