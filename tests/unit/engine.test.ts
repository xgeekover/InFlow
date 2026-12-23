import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { within } from '../../src/engine/abort.ts';
import type { Channel } from '../../src/shared/model.ts';
import { behavior, bench, rule } from '../helpers/bench.ts';
import { drumNetwork, pigeonPost } from '../helpers/fake-protocol.ts';
import { chain, graph, scenario } from '../helpers/graph.ts';

const echo = rule('', [
  { type: 'reply', status: '200', payload: '{"echo":{{request.payload}},"seen":"{{correlationId}}"}' },
]);
const pigeon = (id: string, extra: Partial<Channel> = behavior(echo)) => ({ id, protocol: 'pigeon', ...extra });
const run = (
  channels: Parameters<typeof bench>[0]['channels'],
  s: Parameters<typeof bench>[1],
  o: Partial<Parameters<typeof bench>[0]> = {},
  onSession?: Parameters<typeof bench>[2],
) => bench({ adapters: [pigeonPost(), drumNetwork()], channels, ...o }, s, onSession);
const call = (channelId: string, data: Record<string, unknown> = {}) => ({
  channelId,
  operation: 'call',
  payload: '{"n":1}',
  ...data,
});
const eq = (left: string, right: string) => ({ left, op: 'eq', right });

describe('flow', () => {
  it('passes values from step to step', async () => {
    const r = await run(
      [pigeon('mes')],
      scenario(
        chain({
          set: ['set', { values: { no: 'WO-{{$randomInt 5 5}}' } }],
          a: ['action', call('mes', { payload: '{"no":"{{no}}"}', saveAs: 'first' })],
          b: [
            'assert',
            {
              assertions: [
                eq('first.payload.echo.no', 'WO-5'),
                eq('payload.seen', '{{correlationId}}'),
                eq('status', '200'),
              ],
            },
          ],
        }),
      ),
    );
    expect(r).toMatchObject({ status: 'passed', error: '' });
    expect(r.summary.assertions).toEqual({ total: 3, failed: 0 });
  });
  it('takes the right side of a condition', async () => {
    const make = (v: string) =>
      scenario(
        graph(
          { s: ['start'], c: ['condition', { when: { items: [eq('v', 'yes')] } }], y: ['set'], n: ['set'], e: ['end'] },
          ['s>c', 'c:true>y', 'c:false>n', 'y>e', 'n>e'],
        ),
        { variables: { v } },
      );
    const [yes, no] = await Promise.all([run([], make('yes')), run([], make('no'))]);
    expect([yes.of('y').length, yes.of('n').length, no.of('y').length, no.of('n').length]).toEqual([1, 0, 0, 1]);
  });
  it('runs branches at the same time and continues after the join', async () => {
    const r = await run(
      [],
      scenario(
        graph(
          {
            s: ['start'],
            f: ['fork'],
            a: ['delay', { ms: 150 }],
            b: ['delay', { ms: 150 }],
            j: ['join'],
            z: ['set'],
            e: ['end'],
          },
          ['s>f', 'f>a', 'f>b', 'a>j', 'b>j', 'j>z', 'z>e'],
        ),
      ),
    );
    expect(r.status).toBe('passed');
    expect(Math.abs(r.of('a')[0]!.startedAt - r.of('b')[0]!.startedAt)).toBeLessThan(60);
    expect(r.of('z')).toHaveLength(1);
  });
  it('repeats by count, by list and while a condition holds', async () => {
    const loop = (data: Record<string, unknown>, body: Record<string, unknown> = {}) =>
      scenario(
        graph({ s: ['start'], l: ['loop', data], b: ['set', body], e: ['end'] }, [
          's>l',
          'l:body>b',
          'b>l',
          'l:done>e',
        ]),
        { variables: { go: '1' } },
      );
    expect((await run([], loop({ count: 4 }))).of('b').map((s) => s.iteration)).toEqual(['0', '1', '2', '3']);
    expect((await run([], loop({ kind: 'each', list: 'a, b,c' }))).of('b')).toHaveLength(3);
    expect(
      (await run([], loop({ kind: 'while', when: { items: [eq('go', '1')] } }, { values: { go: '0' } }))).of('b'),
    ).toHaveLength(1);
    expect((await run([], loop({ count: 0 }))).of('b')).toHaveLength(0);
  });
  it('gives overlapping iterations their own values', async () => {
    const r = await run(
      [pigeon('mes')],
      scenario(
        graph(
          {
            s: ['start'],
            l: ['loop', { count: 50, concurrency: 10 }],
            v: ['set', { values: { mine: '{{loop.index}}' } }],
            a: [
              'action',
              call('mes', {
                payload: '{"i":{{mine}}}',
                assertions: [eq('payload.echo.i', '{{mine}}'), eq('payload.echo.i', '{{loop.index}}')],
              }),
            ],
            e: ['end'],
          },
          ['s>l', 'l:body>v', 'v>a', 'a>l', 'l:done>e'],
        ),
      ),
    );
    expect(r.status).toBe('passed');
    expect(new Set(r.of('a').map((s) => s.correlationId)).size).toBe(50);
  });
  it('stops at a failure unless told to continue', async () => {
    const bad = { assertions: [eq('nothing', '1')] };
    const stop = await run([], scenario(chain({ a: ['assert', bad], b: ['set'] })));
    expect(stop.status).toBe('failed');
    expect(stop.of('b')).toHaveLength(0);
    const go = await run([], scenario(chain({ a: ['assert', bad, { continueOnFail: true }], b: ['set'] })));
    expect(go.status).toBe('failed');
    expect(go.of('b')).toHaveLength(1);
  });
  it('ends early from inside a loop, and a failing end fails the run', async () => {
    const r = await run(
      [],
      scenario(
        graph(
          {
            s: ['start'],
            l: ['loop', { count: 9 }],
            c: ['condition', { when: { items: [eq('loop.index', '2')] } }],
            x: ['end', { outcome: 'fail' }],
            e: ['end'],
          },
          ['s>l', 'l:body>c', 'c:true>x', 'c:false>l', 'l:done>e'],
        ),
      ),
    );
    expect(r.status).toBe('failed');
    expect(r.of('c')).toHaveLength(3);
    expect(r.of('e')).toHaveLength(0);
  });
  it('can be cancelled and has a time limit', async () => {
    const slow = scenario(chain({ d: ['delay', { ms: 60_000 }] }));
    const cancelled = await run([], slow, {}, (s) => setTimeout(() => s.cancel(), 50));
    expect(cancelled.status).toBe('cancelled');
    const late = await run([], { ...slow, timeoutMs: 100 } as typeof slow);
    expect(late.status).toBe('failed');
    expect(late.error).toMatch(/longer than 100 ms/);
  });
});

describe('channels', () => {
  it('waits for what a simulated system receives', async () => {
    const r = await run(
      [pigeon('mes')],
      scenario(
        graph(
          {
            s: ['start'],
            f: ['fork'],
            d: ['delay', { ms: 50 }],
            a: ['action', call('mes', { payload: '{"n":7}' })],
            w: [
              'expect',
              { channelId: 'mes', where: { items: [eq('payload.n', '7')] }, assertions: [eq('count', '1')] },
            ],
            j: ['join'],
            e: ['end'],
          },
          ['s>f', 'f>d', 'd>a', 'f>w', 'a>j', 'w>j', 'j>e'],
        ),
      ),
    );
    expect(r).toMatchObject({ status: 'passed' });
  });
  it('never counts one message for two waits', async () => {
    const r = await run(
      [pigeon('mes')],
      scenario(
        chain({
          a: ['action', call('mes')],
          w1: ['expect', { channelId: 'mes' }],
          w2: ['expect', { channelId: 'mes', timeoutMs: 100 }],
        }),
      ),
    );
    expect(r.of('w1')[0]!.status).toBe('passed');
    expect(r.of('w2')[0]!.message).toMatch(/saw 0/);
  });
  it('does not filter by a correlation ID the channel cannot carry', async () => {
    const plain = { ...pigeon('mes'), correlation: { source: 'none', key: '' } } as unknown as Channel;
    const r = await run(
      [plain],
      scenario(chain({ a: ['action', call('mes')], w: ['expect', { channelId: 'mes', timeoutMs: 200 }] })),
    );
    expect(r.error).toBe('');
  });
  it('lets rules keep state', async () => {
    const stateful = {
      behavior: {
        rules: [
          rule('/start', [
            { type: 'setState', stateKey: 'st', payload: 'RUN' },
            { type: 'reply', status: '204' },
          ]),
          rule('', [{ type: 'reply', payload: '{"st":"{{state.st}}"}' }], { when: { items: [eq('state.st', 'RUN')] } }),
          rule('', [{ type: 'reply', status: '409', payload: '{}' }], { when: { items: [eq('state.st', 'IDLE')] } }),
        ],
        generators: [],
        initialState: { st: 'IDLE' },
      },
    } as unknown as Partial<Channel>;
    const r = await run(
      [pigeon('mes', stateful)],
      scenario(
        chain({
          a: ['action', call('mes', { assertions: [eq('status', '409')] })],
          b: ['action', call('mes', { address: '/start' })],
          c: ['action', call('mes', { assertions: [eq('payload.st', 'RUN')] })],
        }),
      ),
    );
    expect(r.error).toBe('');
  });
  it('fails on an error status unless the step checks the status itself', async () => {
    const bad = pigeon('mes', behavior(rule('', [{ type: 'reply', status: '500' }])));
    expect((await run([bad], scenario(chain({ a: ['action', call('mes')] })))).error).toMatch(/status 500/);
    expect(
      (await run([bad], scenario(chain({ a: ['action', call('mes', { assertions: [eq('status', '500')] })] })))).status,
    ).toBe('passed');
  });
  it('publishes on a schedule', async () => {
    const plc = {
      id: 'plc',
      protocol: 'drum',
      behavior: {
        rules: [],
        generators: [{ id: 'g', name: 'g', intervalMs: 20, address: 'beat', payload: '{"seq":{{$seq}}}' }],
        initialState: {},
      },
    } as unknown as Channel;
    const r = await run(
      [plc],
      scenario(
        chain({
          w: ['expect', { channelId: 'plc', observe: 'emitted', address: 'beat', count: 3, matchCorrelation: false }],
        }),
      ),
    );
    expect(r.status).toBe('passed');
  });
  it('hides credentials in everything it records', async () => {
    const r = await run(
      [{ ...pigeon('mes'), virtualConfig: { password: { $secret: 'abc' } } }],
      scenario(
        chain({
          a: ['action', call('mes', { headers: { Authorization: 'Bearer x' }, payload: '{"p":"secret-abc"}' })],
        }),
      ),
    );
    expect(r.status).toBe('passed');
    const text = JSON.stringify(r.traces);
    expect(text).not.toContain('secret-abc');
    expect(text).not.toContain('Bearer');
    expect(text).toContain('***');
  });
});

describe('one scenario, three modes', () => {
  // The "real" system here is an endpoint opened outside the run, the way an actual server would be.
  const drum = drumNetwork();
  const s = scenario(
    chain({
      a: ['action', { channelId: 'bus', operation: 'push', address: 'cmd', payload: '{"go":1}' }],
      w: ['expect', { channelId: 'bus', observe: 'emitted', address: 'done', timeoutMs: 1000 }],
    }),
  );
  const channel = {
    id: 'bus',
    protocol: 'drum',
    ...behavior(rule('cmd', [{ type: 'send', address: 'done', payload: '{"ok":true}' }])),
  };
  it.each(['simulation', 'hybrid', 'real'] as const)('%s', async (mode) => {
    const real = drum.createClient(
      {},
      {
        dataDir: '',
        lost: () => {},
        receive: async (m) => {
          if (m.address === 'cmd')
            await real.execute(
              {
                operation: 'push',
                address: 'done',
                params: {},
                headers: m.headers,
                payload: Buffer.from('{"ok":true}'),
              },
              new AbortController().signal,
            );
          return undefined;
        },
      },
    );
    if (mode !== 'simulation') await real.open();
    const r = await bench(
      { adapters: [drum], channels: [channel], environment: { mode, bindings: { 'sys-bus': 'real' } } },
      s,
    );
    await real.close();
    expect(r.error).toBe('');
    expect(new Set(r.traces.map((t) => t.side))).toEqual(
      new Set(mode === 'simulation' ? ['peer', 'system'] : ['peer']),
    );
  });
  it('skips a step that only the real system can take', async () => {
    const acts = scenario(
      chain({ a: ['action', { channelId: 'bus', operation: 'push', actor: 'system', address: 'x' }] }),
    );
    const r = await bench({ adapters: [drum], channels: [channel], environment: { mode: 'real' } }, acts);
    expect(r.of('a')[0]!.status).toBe('skipped');
    expect(r.status).toBe('passed');
  });
});

describe('faults and recovery', () => {
  const fault = (spec: Record<string, unknown>) =>
    ['fault', { channelId: 'mes', spec }] as ['fault', Record<string, unknown>];
  it('delays, and the step notices', async () => {
    const r = await run(
      [pigeon('mes')],
      scenario(
        chain({
          f: fault({ kind: 'delay', ms: 120, direction: 'in' }),
          a: ['action', call('mes', { assertions: [{ left: 'durationMs', op: 'gte', right: '110' }] })],
          b: ['action', call('mes', { timeoutMs: 50 })],
        }),
      ),
    );
    expect(r.of('a')[0]!.status).toBe('passed');
    expect(r.of('b')[0]!.message).toMatch(/within 50 ms|aborted/);
  });
  it('recovers from an error through retries', async () => {
    const r = await run(
      [pigeon('mes')],
      scenario(
        chain({
          f: fault({ kind: 'error', status: '503', direction: 'in', limit: 2 }),
          a: ['action', call('mes', { retry: { attempts: 5, delayMs: 5 } })],
        }),
      ),
    );
    expect(r.status).toBe('passed');
    expect(r.of('a')[0]!.attempts).toBe(3);
  });
  it('recovers from a disconnect', async () => {
    const r = await run(
      [pigeon('mes')],
      scenario(
        chain({
          f: fault({ kind: 'disconnect', ms: 150 }),
          a: ['action', call('mes', { retry: { attempts: 20, delayMs: 30 } })],
        }),
      ),
    );
    expect(r.status).toBe('passed');
    expect(r.of('a')[0]!.attempts).toBeGreaterThan(2);
  });
  it('detects corrupted data', async () => {
    const r = await run(
      [pigeon('mes')],
      scenario(
        chain({
          f: fault({ kind: 'corrupt', corruptMode: 'field', field: 'echo.n', value: 'X', direction: 'out' }),
          a: ['action', call('mes', { assertions: [eq('payload.echo.n', '1')] })],
        }),
      ),
    );
    expect(r.of('a')[0]!.message).toMatch(/got X/);
  });
  const bulk = (spec: Record<string, unknown> | null, verify: Record<string, unknown> = {}) =>
    scenario(
      graph(
        {
          s: ['start'],
          ...(spec ? { f: fault(spec) } : { f: ['set'] }),
          l: ['loop', { count: 40, concurrency: 8 }],
          a: ['action', { channelId: 'mes', operation: 'push', payload: '{"i":{{loop.index}}}' }],
          v: ['verify', { fromChannelId: 'mes', toChannelId: 'mes', timeoutMs: 300, ...verify }],
          e: ['end'],
        } as Parameters<typeof graph>[0],
        ['s>f', 'f>l', 'l:body>a', 'a>l', 'l:done>v', 'v>e'],
      ),
    );
  const bus = { id: 'mes', protocol: 'drum' };
  it('accounts for every message', async () => {
    expect((await run([bus], bulk(null))).status).toBe('passed');
    const lost = await run([bus], bulk({ kind: 'drop', direction: 'in', limit: 3 }));
    expect(lost.of('v')[0]!.assertions.find((a) => a.name === 'missing')).toMatchObject({
      passed: false,
      actual: expect.stringMatching(/^3 /),
    });
    const twice = await run([bus], bulk({ kind: 'duplicate', direction: 'in', limit: 2 }));
    expect(twice.of('v')[0]!.assertions.find((a) => a.name === 'duplicates')).toMatchObject({
      passed: false,
      actual: expect.stringMatching(/^2 /),
    });
    expect((await run([bus], bulk({ kind: 'drop', direction: 'in', limit: 3 }, { maxMissing: 3 }))).status).toBe(
      'passed',
    );
  });
  it('compares by a key inside the message', async () => {
    const r = await run([bus], bulk(null, { fromKey: 'i', toKey: 'i', ordered: false, maxLatencyMs: 1000 }));
    expect(r.error).toBe('');
    expect(r.of('v')[0]!.assertions.map((a) => a.name)).toContain('p95 latency');
  });
});

describe('a time limit on top of a signal', () => {
  it('ends the work, passes a cancel on and leaves nothing behind', async () => {
    const long = new AbortController();
    const hang = (s: AbortSignal) => new Promise((_, no) => s.addEventListener('abort', () => no(s.reason)));
    await expect(within(long.signal, 5, hang)).rejects.toMatchObject({ name: 'TimeoutError' });
    for (let i = 0; i < 100; i++) await within(long.signal, 1000, async () => i);
    expect(getEventListeners(long.signal, 'abort')).toHaveLength(0);
    const work = within(long.signal, 1000, hang);
    long.abort(new Error('stopped'));
    await expect(work).rejects.toThrow('stopped');
    await expect(within(long.signal, 1000, hang)).rejects.toThrow('stopped');
  });
});
