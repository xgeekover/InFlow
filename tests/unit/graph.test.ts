import { describe, expect, it } from 'vitest';
import { validateGraph, validateScenario } from '../../src/core/graph.ts';
import { Channel, Environment, type FlowGraph, System } from '../../src/shared/model.ts';
import { drumNetwork, pigeonPost } from '../helpers/fake-protocol.ts';
import { chain, graph, scenario } from '../helpers/graph.ts';

const codes = (g: FlowGraph) => validateGraph(g).map((i) => `${i.severity[0]}:${i.code}`);

describe('validateGraph', () => {
  it('accepts nested loops, forks and conditions', () => {
    const g = graph(
      {
        s: ['start'],
        l: ['loop', { count: 2 }],
        f: ['fork'],
        a: ['set'],
        c: ['condition'],
        b: ['set'],
        b2: ['set'],
        j: ['join'],
        after: ['set'],
        e: ['end'],
      },
      [
        's>l',
        'l:body>f',
        'f>a',
        'f>c',
        'c:true>b',
        'c:false>b2',
        'a>j',
        'b>j',
        'b2>j',
        'j>after',
        'after>l',
        'l:done>e',
      ],
    );
    expect(codes(g)).toEqual([]);
  });
  it.each<[string, FlowGraph, string]>([
    ['no start', graph({ e: ['end'] }, []), 'e:noStart'],
    ['a cycle outside a loop', graph({ s: ['start'], a: ['set'], b: ['set'] }, ['s>a', 'a>b', 'b>a']), 'e:cycle'],
    ['two outputs without a fork', graph({ s: ['start'], a: ['set'], b: ['set'] }, ['s>a', 's>b']), 'e:manyOutputs'],
    [
      'a loop that never comes back',
      graph({ s: ['start'], l: ['loop'], a: ['set'] }, ['s>l', 'l:body>a']),
      'e:loopNoReturn',
    ],
    [
      'branches that meet at different joins',
      graph({ s: ['start'], f: ['fork'], a: ['set'], b: ['set'], j: ['join'], k: ['join'] }, [
        's>f',
        'f>a',
        'f>b',
        'a>j',
        'b>k',
      ]),
      'e:forkSplitJoin',
    ],
    ['a join without a fork', graph({ s: ['start'], j: ['join'] }, ['s>j']), 'e:strayJoin'],
    [
      'a fork inside a loop that does not join',
      graph({ s: ['start'], l: ['loop'], f: ['fork'], a: ['set'], b: ['set'] }, [
        's>l',
        'l:body>f',
        'f>a',
        'f>b',
        'a>l',
        'b>l',
      ]),
      'e:forkNoJoin',
    ],
    ['an edge to nowhere', graph({ s: ['start'] }, ['s>zz']), 'e:unknownNode'],
    ['an unreachable node', graph({ s: ['start'], a: ['set'] }, []), 'w:unreachable'],
  ])('reports %s', (_, g, code) => expect(codes(g)).toContain(code));
});

describe('validateScenario', () => {
  const manifests = [pigeonPost().manifest, drumNetwork().manifest];
  const defs = {
    systems: [System.parse({ id: 'mes', name: 'MES', role: 'MES' })],
    channels: [
      Channel.parse({ id: 'p', systemId: 'mes', name: 'p', protocol: 'pigeon', realConfig: {}, virtualConfig: {} }),
      Channel.parse({ id: 'd', systemId: 'mes', name: 'd', protocol: 'drum', realConfig: {} }),
    ],
    schemas: [],
    interfaces: [],
    mappings: [],
  };
  const env = (mode: string, bindings = {}) => Environment.parse({ id: 'e', name: 'e', mode, bindings });
  const check = (nodes: Parameters<typeof chain>[0], e: Environment | null) =>
    validateScenario(scenario(chain(nodes)), defs, e, manifests).map((i) => i.code);

  it('knows what can be observed on a real system', () => {
    const wait = { w: ['expect', { channelId: 'p', observe: 'received' }] } as Parameters<typeof chain>[0];
    expect(check(wait, env('real'))).toEqual(['notObservable']);
    expect(check(wait, env('simulation'))).toEqual([]);
    expect(check({ w: ['expect', { channelId: 'd', observe: 'received' }] }, env('real'))).toEqual([]);
  });
  it('uses the per-system choice in hybrid mode', () => {
    const wait = { w: ['expect', { channelId: 'p', observe: 'received' }] } as Parameters<typeof chain>[0];
    expect(check(wait, env('hybrid', { mes: 'real' }))).toEqual(['notObservable']);
    expect(check(wait, env('hybrid', { mes: 'virtual' }))).toEqual([]);
  });
  it('finds missing settings, references and operations', () => {
    expect(check({ a: ['action', { channelId: 'd', operation: 'push' }] }, env('simulation'))).toEqual(['noConfig']);
    expect(check({ a: ['action', { channelId: 'gone', operation: 'push' }] }, null)).toEqual(['missingRef']);
    expect(check({ a: ['action', { channelId: 'p', operation: 'call', actor: 'system' }] }, null)).toEqual([
      'badOperation',
    ]);
    expect(check({ m: ['map', { mappingId: 'none' }] }, null)).toEqual(['missingRef']);
    expect(check({ f: ['fault', { channelId: 'p' }] }, null)).toEqual(['faultSpecMissing']);
  });
});
