import { describe, expect, it } from 'vitest';
import { createCodec } from '../../src/core/codec.ts';
import { evaluateCondition, runAssertions } from '../../src/core/condition.ts';
import { corruptPayload } from '../../src/core/fault.ts';
import { validateGraph, validateScenario } from '../../src/core/graph.ts';
import { matchesPattern } from '../../src/core/regex.ts';
import { decodeWithSchema, validateMessage } from '../../src/core/schema.ts';
import { Masker } from '../../src/engine/masking.ts';
import { analysisInput } from '../../src/host/ai/assistant.ts';
import { Condition, type Definitions, FaultSpec, MessageSchema } from '../../src/shared/model.ts';
import { behavior, bench, rule } from '../helpers/bench.ts';
import { drumNetwork, pigeonPost } from '../helpers/fake-protocol.ts';
import { chain, graph, scenario } from '../helpers/graph.ts';

/** A test tool must not say "passed" when nothing was checked. Every case here once did, or could have. */
const check = (left: string, op: string, right: string, scope: Record<string, unknown>) =>
  evaluateCondition(Condition.parse({ left, op, right }), scope).passed;
const codes = (g: Parameters<typeof validateGraph>[0]) => validateGraph(g).map((i) => `${i.severity}:${i.code}`);
const defs: Definitions = { systems: [], channels: [], schemas: [], interfaces: [], mappings: [] };
const echo = rule('', [{ type: 'reply', status: '200', payload: '{"echo":{{request.payload}}}' }]);
const run = (
  channels: Parameters<typeof bench>[0]['channels'],
  s: Parameters<typeof bench>[1],
  o: Partial<Parameters<typeof bench>[0]> = {},
  onSession?: Parameters<typeof bench>[2],
) => bench({ adapters: [pigeonPost(), drumNetwork()], channels, ...o }, s, onSession);
const pigeon = { id: 'mes', protocol: 'pigeon', ...behavior(echo) };
const drum = { id: 'bus', protocol: 'drum' };

describe('conditions', () => {
  it('fails when the value to compare with does not exist', () => {
    expect(check('order.qty', 'eq', '{{oder.qty}}', { order: {} })).toBe(false);
    expect(check('order.name', 'contains', '{{typo}}', { order: { name: 'A' } })).toBe(false);
    const [r] = runAssertions([{ name: '', left: 'a', op: 'ne', right: '{{b}}' }], { a: 1 });
    expect(r).toMatchObject({ passed: false });
    expect(r!.expected).toContain('unknown: b');
  });
  it('fails a check of something that is not there, and treats null as a value', () => {
    expect(check('payload.reslt', 'ne', 'ERROR', { payload: { result: 'ERROR' } })).toBe(false);
    expect(check('payload.x', 'notContains', 'E', { payload: {} })).toBe(false);
    expect(check('payload.x', 'notExists', '', { payload: {} })).toBe(true);
    expect(check('a', 'contains', '{{n}}', { a: 'text', n: null })).toBe(false);
    expect(check('a', 'eq', '{{n}}', { a: null, n: null })).toBe(true);
  });
  it('compares codes as text and dates as dates', () => {
    expect(check('a', 'gt', 'B-01', { a: 'A-05' })).toBe(false);
    expect(check('a', 'lt', '2026-01-10', { a: '2026-01-09T23:00:00Z' })).toBe(true);
  });
  it('stops a pattern that would take minutes', () => {
    const t0 = performance.now();
    expect(() => matchesPattern('^(a+)+$', `${'a'.repeat(40)}!`)).toThrow(/too long/);
    expect(() => matchesPattern('^(a|aa)+$', `${'a'.repeat(60)}!`)).toThrow(/too long/);
    expect(() => matchesPattern(`^(${'a?'.repeat(40)})b$`, 'a'.repeat(40))).toThrow(/too long/);
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(matchesPattern('^WO-\\d{4}$', 'WO-1234')).toBe(true);
    expect(matchesPattern('^(A|B)\\d+$', 'C1')).toBe(false);
  });
});

describe('messages', () => {
  const fixed = MessageSchema.parse({
    id: 's',
    name: 's',
    format: 'fixed',
    fields: [
      { path: 'code', type: 'string', length: 4 },
      { path: 'qty', type: 'integer', length: 4, required: true },
    ],
  });
  it('notices a fixed-length message that is too short or too long', () => {
    expect(validateMessage(fixed, decodeWithSchema(fixed, 'AB  0012'))).toEqual([]);
    expect(validateMessage(fixed, decodeWithSchema(fixed, 'AB  00'))[0]).toContain('in the middle');
    expect(validateMessage(fixed, decodeWithSchema(fixed, 'AB'))).toEqual(['qty: required']);
    expect(validateMessage(fixed, decodeWithSchema(fixed, 'AB  0012XYZ'))[0]).toContain('XYZ');
    expect(validateMessage(fixed, 'not decoded')[0]).toContain('not structured');
  });
  it('notices extra columns', () => {
    const csv = MessageSchema.parse({ ...fixed, format: 'delimited', delimiter: '|' });
    expect(validateMessage(csv, decodeWithSchema(csv, 'A|1'))).toEqual([]);
    expect(validateMessage(csv, decodeWithSchema(csv, 'A|1|2'))[0]).toContain('2');
    expect(validateMessage(csv, decodeWithSchema(csv, 'A|1|'))).toEqual([]);
  });
  it('does not pass a rule for the elements of a list that is not there', () => {
    const list = MessageSchema.parse({
      id: 'l',
      name: 'l',
      format: 'json',
      fields: [{ path: 'items[].qty', type: 'integer', required: true }],
    });
    expect(validateMessage(list, { items: [{ qty: 1 }] })).toEqual([]);
    for (const wrong of [{}, { items: 'x' }]) expect(validateMessage(list, wrong)).toHaveLength(1);
  });
  it('writes every Korean syllable, and refuses what a character set cannot hold', () => {
    const codec = (encoding: 'euc-kr' | 'latin1') => createCodec({ format: 'text', schemaId: null, encoding }, []);
    for (const text of ['가나다 ABC', '뷁똠방각하 펲시콜라', '힣'])
      expect(codec('euc-kr').decode(codec('euc-kr').encode(text))).toBe(text);
    expect(() => codec('euc-kr').encode('café 😀')).toThrow(/EUC-KR/);
    expect(codec('latin1').encode('é')).toEqual(Buffer.from([0xe9]));
    expect(() => codec('latin1').encode('작업')).toThrow(/LATIN1/);
  });
  it('keeps absurdly nested JSON as text', () => {
    const codec = createCodec({ format: 'json', schemaId: null, encoding: 'utf8' }, []);
    expect(typeof codec.decode(Buffer.from('['.repeat(100_000) + ']'.repeat(100_000)))).toBe('string');
    const wide = JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ i })));
    expect(codec.decode(Buffer.from(wide))).toHaveLength(1000);
  });
  it('corrupts hex into other hex', () => {
    for (const corruptMode of ['truncate', 'garble'] as const) {
      const out = corruptPayload('02 41 42 43 03 00', [FaultSpec.parse({ kind: 'corrupt', corruptMode })], true);
      expect(out).toMatch(/^([0-9A-F]{2})+$/);
      expect(out).not.toBe('024142430300');
    }
  });
});

describe('graphs', () => {
  it('refuses a path that leads nowhere inside a loop, and warns about it elsewhere', () => {
    const inLoop = graph({ s: ['start'], l: ['loop'], c: ['condition'], a: ['set'], e: ['end'] }, [
      's>l',
      'l:body>c',
      'c:true>a',
      'a>l',
      'l:done>e',
    ]);
    expect(codes(inLoop)).toContain('error:missingOutput');
    const outside = graph({ s: ['start'], c: ['condition'], e: ['end'] }, ['s>c', 'c:true>e']);
    expect(codes(outside)).toEqual(['warning:missingOutput']);
  });
  it('refuses two forks that share a join', () => {
    const g = graph(
      { s: ['start'], f: ['fork'], g: ['fork'], a: ['set'], b: ['set'], c: ['set'], j: ['join'], e: ['end'] },
      ['s>f', 'f>g', 'f>c', 'g>a', 'g>b', 'a>j', 'b>j', 'c>j', 'j>e'],
    );
    expect(codes(g)).toContain('error:sharedJoin');
    // Only one side of a condition runs, so its forks may meet at the same join.
    const either = graph(
      {
        s: ['start'],
        c: ['condition'],
        f: ['fork'],
        g: ['fork'],
        a: ['set'],
        b: ['set'],
        x: ['set'],
        y: ['set'],
        j: ['join'],
        e: ['end'],
      },
      ['s>c', 'c:true>f', 'c:false>g', 'f>a', 'f>b', 'g>x', 'g>y', 'a>j', 'b>j', 'x>j', 'y>j', 'j>e'],
    );
    expect(codes(either)).toEqual([]);
  });
  it('refuses variable names that a check would never see', () => {
    const s = scenario(chain({ a: ['set', { values: { status: 'x' } }] }), { variables: { count: '1' } });
    const found = validateScenario(s, defs, null, []).filter((i) => i.code === 'reservedName');
    expect(found.map((i) => i.detail).sort()).toEqual(['count', 'status']);
  });
});

describe('runs', () => {
  const each = (list: string) =>
    scenario(
      graph({ s: ['start'], l: ['loop', { kind: 'each', list }], b: ['set'], e: ['end'] }, [
        's>l',
        'l:body>b',
        'b>l',
        'l:done>e',
      ]),
    );
  it('goes through every item of a list, and fails when there is no list', async () => {
    expect((await run([], each('1,'.repeat(1500)))).of('b')).toHaveLength(1500);
    expect((await run([], each('["A,1","B"]'))).of('b')).toHaveLength(2);
    expect((await run([], each('{{last.payload.items}}'))).status).toBe('failed');
  });
  it('fails when a while loop runs into its limit', async () => {
    const make = (when: object) =>
      scenario(
        graph({ s: ['start'], l: ['loop', { kind: 'while', maxIterations: 5, when }], b: ['set'], e: ['end'] }, [
          's>l',
          'l:body>b',
          'b>l',
          'l:done>e',
        ]),
        { variables: { go: '1' } },
      );
    const endless = await run([], make({ items: [{ left: 'go', op: 'eq', right: '1' }] }));
    expect(endless.status).toBe('failed');
    expect(endless.of('b')).toHaveLength(5);
    expect((await run([], make({ items: [{ left: 'loop.index', op: 'lt', right: '5' }] }))).status).toBe('passed');
  });
  it('stops when a decision compares with a value that does not exist', async () => {
    const r = await run(
      [],
      scenario(
        graph(
          {
            s: ['start'],
            l: ['loop', { kind: 'while', when: { items: [{ left: 'go', op: 'ne', right: '{{env.TYPO}}' }] } }],
            b: ['set'],
            e: ['end'],
          },
          ['s>l', 'l:body>b', 'b>l', 'l:done>e'],
        ),
        { variables: { go: '1' } },
      ),
    );
    expect(r.status).toBe('failed');
    expect(r.error).toContain('env.TYPO');
  });
  it('lets a simulator rule look at state that was never set', async () => {
    const dedupe = {
      ...pigeon,
      ...behavior(
        rule('', [{ type: 'reply', payload: '{"first":true}' }], {
          when: { items: [{ left: 'request.payload.n', op: 'ne', right: '{{state.last}}' }] },
        }),
      ),
    };
    const s = scenario(chain({ a: ['action', { channelId: 'mes', operation: 'call', payload: '{"n":1}' }] }));
    expect((await run([dedupe], s)).status).toBe('passed');
  });
  it('can be cancelled in the middle of steps that never wait', async () => {
    const t0 = performance.now();
    const s = scenario(
      graph({ s: ['start'], l: ['loop', { count: 1_000_000 }], b: ['set'], e: ['end'] }, [
        's>l',
        'l:body>b',
        'b>l',
        'l:done>e',
      ]),
    );
    const r = await run([], s, {}, (session) => setTimeout(() => session.cancel(), 100));
    expect(r.status).toBe('cancelled');
    expect(performance.now() - t0).toBeLessThan(5000);
  });
  it('checks every message of a wait, not only the first', async () => {
    const send = (qty: number): ['action', Record<string, unknown>] => [
      'action',
      { channelId: 'bus', operation: 'push', address: 't', payload: `{"qty":${qty}}` },
    ];
    const r = await run(
      [drum],
      scenario(
        chain({
          a: send(1),
          b: send(1),
          c: send(9),
          w: [
            'expect',
            {
              channelId: 'bus',
              count: 3,
              timeoutMs: 1000,
              matchCorrelation: false,
              assertions: [{ left: 'payload.qty', op: 'eq', right: '1' }],
            },
          ],
        }),
      ),
    );
    expect(r.status).toBe('failed');
    expect(r.of('w').at(-1)!.message).toContain('#3');
  });
  it('checks a mapped message against its target schema', async () => {
    const schemas = [
      { id: 't', name: 't', format: 'json', fields: [{ path: 'orderNo', type: 'string', required: true }] },
    ];
    const mappings = [{ id: 'm', name: 'm', targetSchemaId: 't', rules: [{ target: 'no', source: 'n' }] }];
    const s = scenario(
      chain({
        a: ['action', { channelId: 'mes', operation: 'call', payload: '{"n":"A"}' }],
        m: ['map', { mappingId: 'm', input: '{{last.payload.echo}}', saveAs: 'out' }],
      }),
    );
    expect((await run([pigeon], s, { schemas, mappings })).status).toBe('failed');
  });

  describe('delivery checks', () => {
    const verify = (data: Record<string, unknown> = {}): ['verify', Record<string, unknown>] => [
      'verify',
      { fromChannelId: 'bus', fromSide: 'sent', toChannelId: 'bus', toSide: 'received', timeoutMs: 300, ...data },
    ];
    const send: ['action', Record<string, unknown>] = [
      'action',
      { channelId: 'bus', operation: 'push', address: 't', payload: '{"orderNo":"A1"}' },
    ];
    const real = { environment: { mode: 'hybrid' as const, bindings: { 'sys-bus': 'real' as const } } };
    const observer = { ...drum, realConfig: {}, virtualConfig: {} };
    const fault = (kind: string): ['fault', Record<string, unknown>] => [
      'fault',
      { channelId: 'bus', action: 'inject', spec: { kind, direction: 'out', copies: 1 } },
    ];
    it('sees a message that a fault on our own side lost', async () => {
      const r = await run([observer], scenario(chain({ f: fault('drop'), a: send, v: verify() })), real);
      expect(r.status).toBe('failed');
      expect(r.of('v').at(-1)!.data).toMatchObject({ sent: 1, received: 0 });
    });
    it('fails when the key is not in the messages', async () => {
      const virtual = await run(
        [drum],
        scenario(chain({ a: send, v: verify({ fromKey: 'orderNumber', toKey: 'orderNumber' }) })),
      );
      expect(virtual.status).toBe('failed');
      const good = await run(
        [drum],
        scenario(chain({ a: send, v: verify({ fromKey: 'payload.orderNo', toKey: 'orderNo' }) })),
      );
      expect(good).toMatchObject({ status: 'passed', error: '' });
    });
    it('sees a message that the simulator sent and that was lost', async () => {
      const emit: ['action', Record<string, unknown>] = [
        'action',
        { channelId: 'bus', operation: 'push', actor: 'system', address: 'r', payload: '{"orderNo":"B1"}' },
      ];
      const check = verify({ fromSide: 'emitted', toSide: 'emitted' });
      expect((await run([drum], scenario(chain({ a: emit, v: check })))).status).toBe('passed');
      const r = await run([drum], scenario(chain({ f: fault('drop'), a: emit, v: check })));
      expect(r.status).toBe('failed');
      expect(r.of('v').at(-1)!.data).toMatchObject({ sent: 1, received: 0 });
    });
    it('counts an injected second copy as a duplicate', async () => {
      const spec = { kind: 'duplicate', direction: 'out', copies: 1 };
      const peerOnly = await run(
        [drum],
        scenario(
          chain({
            f: ['fault', { channelId: 'bus', action: 'inject', spec: { ...spec, direction: 'in' } }],
            a: send,
            v: verify(),
          }),
        ),
      );
      expect(peerOnly.status).toBe('failed');
      expect(peerOnly.of('v').at(-1)!.message).toContain('duplicates');
    });
  });

  it('applies faults to the answers of a real system and measures injected delays', async () => {
    const mk = (spec: object, assertions: object[] = []) =>
      scenario(
        chain({
          f: ['fault', { channelId: 'mes', action: 'inject', spec }],
          a: ['action', { channelId: 'mes', operation: 'call', payload: '{"n":1}', assertions }],
        }),
      );
    // The other end is a simulator that a second channel holds open.
    const adapter = pigeonPost();
    const far = adapter.createSimulator!(
      {},
      {
        receive: async () => ({ status: '200', headers: {}, payload: Buffer.from('{"n":1}') }),
        lost: () => {},
        dataDir: '',
      },
    );
    await far.open();
    const o = { adapters: [adapter], environment: { mode: 'real' as const } };
    const lost = await run([pigeon], mk({ kind: 'drop', direction: 'in' }), o);
    expect(lost.of('a').at(-1)!.message).toContain('dropped by a fault');
    const wrong = await run([pigeon], mk({ kind: 'error', direction: 'in', status: '503' }), o);
    expect(wrong.status).toBe('failed');
    const slow = await run(
      [pigeon],
      mk({ kind: 'delay', direction: 'out', ms: 120 }, [{ left: 'durationMs', op: 'gte', right: '115' }]),
      o,
    );
    expect(slow).toMatchObject({ status: 'passed', error: '' });
  });
  it('ends an injected disconnect when the faults are cleared', async () => {
    const t0 = performance.now();
    const r = await run(
      [pigeon],
      scenario(
        chain({
          f: ['fault', { channelId: 'mes', action: 'inject', spec: { kind: 'disconnect', ms: 60_000 } }],
          c: ['fault', { channelId: 'mes', action: 'clear' }],
          a: ['action', { channelId: 'mes', operation: 'call', payload: '1', retry: { attempts: 5, delayMs: 50 } }],
        }),
      ),
    );
    expect(r.status).toBe('passed');
    expect(performance.now() - t0).toBeLessThan(5000);
  });
  it('accepts a request whose rule only sends something else', async () => {
    const quiet = { ...pigeon, ...behavior(rule('', [{ type: 'setState', stateKey: 'x', payload: '1' }])) };
    const r = await run([quiet], scenario(chain({ a: ['action', { channelId: 'mes', operation: 'call' }] })));
    expect(r).toMatchObject({ status: 'passed', error: '' });
  });
  it('shows a rule that cannot be evaluated instead of losing the connection', async () => {
    const bad = {
      ...pigeon,
      ...behavior(
        rule('', [{ type: 'reply', payload: '{}' }], {
          when: { items: [{ left: 'request.payload.n', op: 'matches', right: '(' }] },
        }),
      ),
    };
    const s = scenario(chain({ a: ['action', { channelId: 'mes', operation: 'call', payload: '{"n":1}' }] }));
    const r = await run([bad], s);
    expect(r.status).toBe('failed');
    expect(r.traces.some((t) => t.error.startsWith('Rule failed'))).toBe(true);
  });
  it('keeps a stored password that an answer repeats out of steps and variables', async () => {
    const leaky = {
      ...pigeon,
      virtualConfig: { pw: { $secret: 'abc' } },
      ...behavior(
        rule('', [
          { type: 'reply', status: '500', headers: { 'set-cookie': 'sid=1' }, payload: '{"echo":"secret-abc"}' },
        ]),
      ),
    };
    const r = await run(
      [leaky],
      scenario(
        chain({
          a: [
            'action',
            { channelId: 'mes', operation: 'call', assertions: [{ left: 'payload.echo', op: 'eq', right: 'x' }] },
          ],
        }),
      ),
    );
    const everything = JSON.stringify([r.steps, r.summary, r.traces, r.error]);
    expect(everything).not.toContain('secret-abc');
    expect(everything).not.toContain('sid=1');
  });
  it('gives later steps the real answer and hides sessions wherever they are used', async () => {
    const login = {
      ...pigeon,
      virtualConfig: { username: 'joe', pw: { $secret: 'abc' } },
      ...behavior(
        rule('login', [
          {
            type: 'reply',
            headers: { 'set-cookie': 'SID=abcdef123456; Path=/' },
            payload: `{"user":"secret-abc-user","basic":"${Buffer.from('joe:secret-abc').toString('base64')}"}`,
          },
        ]),
        rule('', [{ type: 'reply', payload: '{"same":"{{request.payload.user}}"}' }]),
      ),
    };
    const r = await run(
      [login],
      scenario(
        chain({
          a: [
            'action',
            {
              channelId: 'mes',
              operation: 'call',
              address: 'login',
              saveAs: 'login',
              assertions: [{ left: 'headers.set-cookie', op: 'contains', right: 'SID=' }],
            },
          ],
          b: [
            'action',
            {
              channelId: 'mes',
              operation: 'call',
              payload: '{"user":"{{login.payload.user}}","cookie":"{{login.headers.set-cookie}}"}',
              assertions: [{ left: 'payload.same', op: 'eq', right: '{{login.payload.user}}' }],
            },
          ],
          c: ['assert', { assertions: [{ left: 'login.headers.set-cookie', op: 'eq', right: 'x' }] }],
        }),
      ),
    );
    expect(r.of('b').at(-1)).toMatchObject({ status: 'passed' });
    const everything = JSON.stringify([r.steps, r.summary, r.traces, r.error]);
    for (const hidden of ['secret-abc', 'abcdef123456', Buffer.from('joe:secret-abc').toString('base64').slice(0, 18)])
      expect(everything).not.toContain(hidden);
  });
});

describe('AI requests', () => {
  it('hold no text of an error that could quote a message, unless the user allows it', () => {
    const step = (message: string) => ({
      nodeId: 'a',
      label: 'a',
      kind: 'action',
      iteration: '',
      message,
      assertions: [],
    });
    const input = (send: boolean) =>
      JSON.stringify(
        analysisInput(send, {
          run: { scenarioName: 's', mode: 'real', status: 'failed', summary: null },
          snapshot: { scenario: scenario(chain({ a: ['set'] })), defs, environment: {} },
          failed: [
            step('Unexpected token ], ..."LOT-A1","LOT-B2",]" is not valid JSON'),
            step('The duplicate key value is (LOT-A1, 900101).'),
            step("ORA-00001: Duplicate entry 'LOT-A1'"),
            step('No answer within 500 ms'),
          ],
          problems: [],
        } as never),
      );
    expect(input(false)).not.toContain('LOT-');
    expect(input(false)).toContain('ORA-00001');
    expect(input(false)).toContain('No answer within 500 ms');
    expect(input(true)).toContain('LOT-A1');
  });
});

describe('masking', () => {
  it('keeps the shape of a result, whatever the password is', async () => {
    for (const word of ['pass', 'data', '1234', 'status']) {
      const c = { ...pigeon, virtualConfig: { pw: { $secret: word } } };
      const r = await bench(
        { adapters: [pigeonPost()], channels: [c], resolveSecrets: async () => ({ [word]: word }) },
        scenario(
          chain({
            a: [
              'action',
              {
                channelId: 'mes',
                operation: 'call',
                payload: '{"n":12345,"m":1234}',
                assertions: [{ left: 'status', op: 'eq', right: '200' }],
              },
            ],
          }),
        ),
      );
      expect(r.summary).toMatchObject({ steps: { passed: 3, failed: 0 }, assertions: { total: 1, failed: 0 } });
      expect(r.of('a').at(-1)).toMatchObject({ status: 'passed', durationMs: expect.any(Number) });
      expect(r.of('a').at(-1)!.data).toMatchObject({ request: { payload: { n: 12345 } } });
    }
  });
  it('learns the value of a cookie and not its attributes', () => {
    const m = new Masker();
    m.learn({
      'set-cookie':
        'SID=abcdef123456; Path=/api/orders; Domain=mes.example.com; Expires=Wed, 21 Oct 2026 07:28:00 GMT, T=zyxwvu98',
      authorization: 'Bearer token-value-1',
    });
    expect(m.text('/api/orders mes.example.com 21 Oct')).toBe('/api/orders mes.example.com 21 Oct');
    expect(m.text('a abcdef123456 b zyxwvu98 c token-value-1')).toBe('a *** b *** c ***');
  });
  it('stays quick with a new token in every message', () => {
    const m = new Masker().add(['pass.word(1)']);
    const body = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`field${i}`, `some ordinary value ${i}`]));
    const t0 = performance.now();
    for (let i = 0; i < 8000; i++) {
      m.learn({ 'x-csrf-token': `token-${i}-abcdefgh` });
      m.value(body);
    }
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(m.value({ a: 'x pass.word(1) y token-7999-abcdefgh' })).toEqual({ a: 'x *** y ***' });
  });
  it('masks a long token before it is cut', async () => {
    const token = 'eyJhbGciOi'.repeat(80);
    const c = {
      ...pigeon,
      ...behavior(rule('', [{ type: 'reply', headers: { 'x-auth-token': token }, payload: '{}' }])),
    };
    const r = await run(
      [c],
      scenario(
        chain({
          a: [
            'action',
            {
              channelId: 'mes',
              operation: 'call',
              assertions: [{ left: 'headers.x-auth-token', op: 'eq', right: 'x' }],
            },
          ],
        }),
      ),
    );
    expect(r.status).toBe('failed');
    expect(JSON.stringify([r.steps, r.summary, r.error, r.traces])).not.toContain(token.slice(0, 20));
  });
});

describe('what a simulator sent', () => {
  const emitted = { fromChannelId: 'bus', fromSide: 'emitted', toChannelId: 'bus', toSide: 'emitted', timeoutMs: 1500 };
  it('counts a step that was repeated once', async () => {
    const r = await run(
      [drum],
      scenario(
        chain({
          f: ['fault', { channelId: 'bus', action: 'inject', spec: { kind: 'disconnect', ms: 300 } }],
          a: [
            'action',
            {
              channelId: 'bus',
              operation: 'push',
              actor: 'system',
              address: 'r',
              payload: '1',
              retry: { attempts: 20, delayMs: 60 },
            },
          ],
          v: ['verify', emitted],
        }),
      ),
    );
    expect(r).toMatchObject({ status: 'passed', error: '' });
  });
  it('finds the correlation ID in what a generator sends, and ignores what it sent too early', async () => {
    const slow = drumNetwork();
    const join = slow.createClient;
    slow.createClient = (config, ctx) => {
      const e = join(config, ctx);
      return { ...e, open: () => new Promise((r) => setTimeout(() => r(e.open()), 250)) };
    };
    const c = {
      ...drum,
      correlation: { source: 'payload' as const, key: 'id' },
      behavior: {
        rules: [],
        initialState: {},
        generators: [
          {
            id: 'g',
            name: 'g',
            enabled: true,
            intervalMs: 50,
            operation: '',
            address: 't',
            payload: '{"id":"{{$uuid}}"}',
          },
        ],
      },
    };
    const r = await run(
      [c],
      scenario(chain({ d: ['delay', { ms: 300 }], v: ['verify', { ...emitted, timeoutMs: 100 }] })),
      {
        adapters: [slow],
      },
    );
    expect(r).toMatchObject({ status: 'passed', error: '' });
    expect((r.of('v').at(-1)!.data as { sent: number }).sent).toBeGreaterThan(2);
  });
  it('skips messages without the field a filter looks at', async () => {
    const push = (payload: string): ['action', Record<string, unknown>] => [
      'action',
      { channelId: 'bus', operation: 'push', address: 't', payload },
    ];
    const wait = (right: string): ['expect', Record<string, unknown>] => [
      'expect',
      {
        channelId: 'bus',
        timeoutMs: 500,
        matchCorrelation: false,
        where: { items: [{ left: 'want', op: 'eq', right }] },
      },
    ];
    const make = (right: string) =>
      scenario(chain({ a: push('{"hb":1}'), b: push('{"order":"A1"}'), w: wait(right) }), {
        variables: { want: 'A1' },
      });
    expect((await run([drum], make('{{payload.order}}'))).status).toBe('passed');
    const typo = await run([drum], make('{{wnt}}'));
    expect(typo.error).toContain('wnt');
  });
});
