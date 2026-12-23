import { describe, expect, it } from 'vitest';
import { MANIFESTS } from '../../src/adapters/registry.ts';
import { validateGraph } from '../../src/core/graph.ts';
import { sample } from '../../src/host/sample.ts';
import { SAMPLE_EN } from '../../src/host/sample-en.ts';
import en from '../../src/renderer/i18n/en.ts';
import ko from '../../src/renderer/i18n/ko.ts';
import { fieldsFromSample } from '../../src/renderer/lib/sample-fields.ts';
import {
  addNode,
  connect,
  duplicateNodes,
  emptyScenario,
  makeNode,
  removeParts,
} from '../../src/renderer/pages/designer/editor.ts';
import { autoLayout } from '../../src/renderer/pages/designer/layout.ts';
import { toHops } from '../../src/renderer/pages/runs/flow.ts';
import type { TraceRow } from '../../src/shared/ipc.ts';
import { NODE_DATA, type NodeKind } from '../../src/shared/model.ts';

const node = (kind: NodeKind) => makeNode(kind, 0, 0, undefined, MANIFESTS);
const errors = (g: Parameters<typeof validateGraph>[0]) => validateGraph(g).filter((i) => i.severity === 'error');

describe('scenario editing', () => {
  it('every kind of node can be created', () => {
    for (const kind of Object.keys(NODE_DATA) as NodeKind[]) expect(node(kind).kind).toBe(kind);
  });
  it('a step put after another keeps the flow connected', () => {
    let s = emptyScenario('x');
    const delay = node('delay');
    s = addNode(s, delay, 'start');
    expect(s.graph.edges.map((e) => [e.source, e.target])).toEqual([
      ['start', delay.id],
      [delay.id, 'end'],
    ]);
    const loop = node('loop');
    s = addNode(s, loop, delay.id);
    // The flow goes on when the loop is done; the body is still open.
    expect(s.graph.edges.find((e) => e.source === loop.id)).toMatchObject({ handle: 'done', target: 'end' });
    const body = node('delay');
    s = connect(addNode(s, body, loop.id), body.id, loop.id, 'out');
    expect(errors(s.graph)).toEqual([]);
    // Taking the step out joins its neighbours again.
    s = removeParts(s, [delay.id], []);
    expect(s.graph.edges.some((e) => e.source === 'start' && e.target === loop.id)).toBe(true);
    expect(errors(s.graph)).toEqual([]);
  });
  it('one output leads to one place, except for a fork', () => {
    let s = emptyScenario('x');
    const [a, b, fork] = [node('delay'), node('delay'), node('fork')];
    for (const n of [a, b, fork]) s = addNode(s, n, null);
    s = connect(connect(s, 'start', a.id, 'out'), 'start', b.id, 'out');
    expect(s.graph.edges.filter((e) => e.source === 'start').map((e) => e.target)).toEqual([b.id]);
    s = connect(connect(s, fork.id, a.id, 'out'), fork.id, b.id, 'out');
    expect(s.graph.edges.filter((e) => e.source === fork.id)).toHaveLength(2);
    expect(connect(s, 'end', a.id, 'out')).toBe(s);
    expect(connect(s, a.id, 'start', 'out')).toBe(s);
    expect(connect(s, a.id, a.id, 'out')).toBe(s);
  });
  it('a copy has its own identity and its own lines', () => {
    let s = emptyScenario('x');
    const [a, b] = [node('delay'), node('assert')];
    s = addNode(addNode(s, a, 'start'), b, a.id);
    const { next, ids } = duplicateNodes(s, ['start', a.id, b.id]);
    expect(ids).toHaveLength(2);
    expect(next.graph.nodes.filter((n) => n.kind === 'start')).toHaveLength(1);
    expect(next.graph.edges.filter((e) => ids.includes(e.source) && ids.includes(e.target))).toHaveLength(1);
  });
  it('automatic layout never puts two nodes in one place and copes with loops', () => {
    let s = emptyScenario('x');
    const loop = node('loop');
    const fork = node('fork');
    const [a, b, join] = [node('delay'), node('delay'), node('join')];
    s = addNode(addNode(s, loop, 'start'), fork, loop.id);
    s = addNode(addNode(s, a, fork.id), b, fork.id);
    s = addNode(s, join, a.id);
    s = connect(connect(s, b.id, join.id, 'out'), join.id, loop.id, 'out');
    expect(errors(s.graph)).toEqual([]);
    const places = autoLayout(s.graph).nodes.map((n) => `${n.x},${n.y}`);
    expect(new Set(places).size).toBe(places.length);
  });
});

describe('flow trace', () => {
  const m = (
    seq: number,
    side: 'peer' | 'system',
    direction: 'in' | 'out',
    phase: 'message' | 'response' = 'message',
    error = '',
  ): TraceRow =>
    ({
      seq,
      side,
      direction,
      phase,
      ts: seq,
      channelId: 'c',
      systemId: 's',
      error,
      faults: error ? ['error'] : [],
    }) as unknown as TraceRow;
  it('joins both ends of a message and keeps a lost one', () => {
    const hops = toHops([
      m(1, 'peer', 'out'),
      m(2, 'system', 'in'),
      m(3, 'system', 'out', 'response'),
      m(5, 'peer', 'in', 'response'),
      m(6, 'peer', 'out'),
    ]);
    expect(hops.map((h) => [h.toSystem, h.transitMs])).toEqual([
      [true, 1],
      [false, 2],
      [true, null],
    ]);
  });
  it('shows a fault that only the receiving end saw', () => {
    expect(toHops([m(1, 'peer', 'out'), m(2, 'system', 'in', 'message', 'broken')])[0]!.message).toMatchObject({
      error: 'broken',
      faults: ['error'],
    });
  });
});

describe('forms', () => {
  it('describes a JSON sample', () => {
    expect(
      fieldsFromSample('{"a":1,"b":1.5,"c":{"d":"x"},"e":[{"f":true}],"g":"2026-01-01T00:00:00Z","h":null}')!.map(
        (f) => `${f.path}:${f.type}`,
      ),
    ).toEqual(['a:integer', 'b:number', 'c:object', 'c.d:string', 'e:array', 'e[].f:boolean', 'g:datetime']);
    expect(fieldsFromSample('[1]')).toBeNull();
    expect(fieldsFromSample('{')).toBeNull();
  });
  it('both languages have every text', () => {
    const paths = (o: object, at = ''): string[] =>
      Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? paths(v, `${at}${k}.`) : [`${at}${k}`]));
    expect(paths(en).sort()).toEqual(paths(ko).sort());
  });
  it('the sample factory is all English in English, and works on the same things', () => {
    const strings = (v: unknown): string[] =>
      typeof v === 'string' ? [v] : v !== null && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];
    const korean = (v: unknown) => strings(v).filter((x) => /[가-힣]/.test(x));
    expect(korean(sample('en'))).toEqual([]);
    // Every translation is used, so none is left behind when the sample changes.
    expect([...new Set(korean(sample('ko')))].sort()).toEqual(Object.keys(SAMPLE_EN).sort());
    expect(sample('en').map(([k, items]) => [k, items.map((i) => i.id)])).toEqual(
      sample('ko').map(([k, items]) => [k, items.map((i) => i.id)]),
    );
  });
});
