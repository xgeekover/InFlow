import type { Definitions, Environment, FlowEdge, FlowGraph, FlowNode, Scenario } from '../shared/model.ts';
import { bindingOf } from './mode.ts';
import { type AdapterManifest, correlates } from './port.ts';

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
    | 'sharedJoin'
    | 'reservedName'
    | 'strayJoin'
    | 'loopNoReturn'
    | 'missingRef'
    | 'badOperation'
    | 'noConfig'
    | 'notObservable'
    | 'systemActorOnReal'
    | 'noSimulator'
    | 'faultSpecMissing'
    | 'noCorrelation';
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

/** Names a check uses for the last result. A variable with the same name would never be seen. */
export const RESERVED = new Set([
  'last',
  'payload',
  'status',
  'headers',
  'durationMs',
  'count',
  'address',
  'operation',
  'env',
  'run',
  'loop',
  'correlationId',
]);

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
  /** Joins that a fork on the way has already closed. */
  closed: Set<string>;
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
  const empty = (): Reach => ({ joins: new Set(), loops: new Set(), ends: false, closed: new Set() });
  const merge = (into: Reach, from: Reach) => {
    for (const j of from.joins) into.joins.add(j);
    for (const l of from.loops) into.loops.add(l);
    for (const c of from.closed) into.closed.add(c);
    into.ends ||= from.ends;
  };

  /** Follows one output. One that leads nowhere ends the scenario, which inside a loop is never meant. */
  const follow = (from: string, handle: string, openLoops: string[]): Reach => {
    const to = index.next(from, handle)[0];
    if (to === undefined && (openLoops.length > 0 || index.nodes.get(from)!.kind === 'condition'))
      issues.push({
        nodeId: from,
        severity: openLoops.length > 0 ? 'error' : 'warning',
        code: 'missingOutput',
        detail: handle,
      });
    return walk(to, openLoops);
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
      merge(reach, follow(id, 'true', openLoops));
      merge(reach, follow(id, 'false', openLoops));
    } else if (node.kind === 'loop') {
      const body = walk(index.next(id, 'body')[0], [...openLoops, id]);
      if (!body.loops.has(id) || body.joins.size > 0)
        issues.push({ nodeId: id, severity: 'error', code: 'loopNoReturn' });
      for (const l of body.loops) if (l !== id) issues.push({ nodeId: id, severity: 'error', code: 'loopNoReturn' });
      merge(reach, follow(id, 'done', openLoops));
    } else if (node.kind === 'fork') {
      const joins = new Set<string>();
      let stopped = false;
      const closed: string[] = [];
      for (const target of index.next(id)) {
        // A branch cannot leave the loop that contains the fork, so no loop is open for it.
        const branch = walk(target, openLoops);
        if (branch.loops.size > 0) issues.push({ nodeId: id, severity: 'error', code: 'forkNoJoin' });
        for (const j of branch.joins) joins.add(j);
        closed.push(...branch.closed);
        stopped ||= branch.ends;
      }
      for (const c of closed) reach.closed.add(c);
      if (joins.size > 1) issues.push({ nodeId: id, severity: 'error', code: 'forkSplitJoin' });
      else if (joins.size === 0) {
        reach.ends = true;
        const twice = closed.find((c, i) => closed.indexOf(c) !== i);
        if (twice) issues.push({ nodeId: twice, severity: 'error', code: 'sharedJoin' });
        if (openLoops.length > 0) issues.push({ nodeId: id, severity: 'error', code: 'forkNoJoin' });
      } else {
        if (stopped) issues.push({ nodeId: id, severity: 'warning', code: 'forkNoJoin' });
        const join = [...joins][0]!;
        // The steps after a join run once for the fork it closes, so a second fork would run them again.
        // Forks on the two sides of a condition may share one, because only one of them ever runs.
        closed.push(join);
        if (new Set(closed).size < closed.length) issues.push({ nodeId: join, severity: 'error', code: 'sharedJoin' });
        reach.closed.add(join);
        merge(reach, follow(join, 'out', openLoops));
      }
    } else merge(reach, follow(id, 'out', openLoops));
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

  for (const name of Object.keys(scenario.variables))
    if (RESERVED.has(name)) issues.push({ nodeId: null, severity: 'error', code: 'reservedName', detail: name });
  for (const n of scenario.graph.nodes) {
    const names = n.kind === 'set' ? Object.keys(n.data.values) : 'saveAs' in n.data ? [n.data.saveAs] : [];
    for (const name of names) if (RESERVED.has(name)) add(n.id, 'reservedName', name);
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
      const channel = channels.get(n.data.channelId);
      const manifest = channel && byProtocol.get(channel.protocol);
      const binding = channel && environment ? bindingOf(environment, channel.systemId) : 'virtual';
      if (n.data.matchCorrelation && channel && manifest && !correlates(manifest, channel, binding))
        add(n.id, 'noCorrelation', channel.name, 'warning');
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
