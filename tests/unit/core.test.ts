import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { createCodec } from '../../src/core/codec.ts';
import { evaluateCondition } from '../../src/core/condition.ts';
import { corruptPayload, FaultPipeline } from '../../src/core/fault.ts';
import { globMatch } from '../../src/core/glob.ts';
import { applyMapping } from '../../src/core/mapping.ts';
import { getPath, setPath } from '../../src/core/path.ts';
import { normalizeConfig } from '../../src/core/port.ts';
import { reasonOf } from '../../src/core/reason.ts';
import { decodeWithSchema, encodeWithSchema, validateMessage } from '../../src/core/schema.ts';
import { checkIntegrity, percentile } from '../../src/core/stats.ts';
import { formatDate, renderJson, renderPayload, renderText, renderValue } from '../../src/core/template.ts';
import { FaultSpec, Mapping, MessageSchema } from '../../src/shared/model.ts';

const c = (left: string, op: string, right = '') => ({ left, op, right }) as Parameters<typeof evaluateCondition>[0];

describe('path', () => {
  it('reads and writes nested values', () => {
    const o: Record<string, unknown> = {};
    setPath(o, 'order.items[1].qty', 3);
    expect(getPath(o, '$.order.items.1.qty')).toBe(3);
    expect(getPath(o, 'order.items.length')).toBe(2);
    expect(getPath(o, 'order.none.deep')).toBeUndefined();
  });
  it('does not reach or change the prototype', () => {
    expect(getPath({}, 'constructor.name')).toBeUndefined();
    expect(() => setPath({}, '__proto__.polluted', 1)).toThrow();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('template', () => {
  const scope = { no: 'WO-1', qty: 5, note: 'say "hi"\n', o: { a: [1, 2] } };
  it('keeps types for a single token and joins text otherwise', () => {
    expect(renderValue('{{qty}}', scope)).toBe(5);
    expect(renderText('/orders/{{no}}/{{ missing }}', scope)).toBe('/orders/WO-1/');
  });
  it('writes valid JSON whatever the values contain', () => {
    const text = renderJson('{"no":"{{no}}","qty":{{qty}},"note":"{{note}}","o":{{o}},"gone":{{gone}}}', scope);
    expect(JSON.parse(text)).toEqual({ no: 'WO-1', qty: 5, note: 'say "hi"\n', o: { a: [1, 2] }, gone: null });
  });
  it('knows the difference between JSON and text bodies', () => {
    expect(renderPayload('{"a":{{qty}}}', scope, true)).toEqual({ a: 5 });
    expect(renderPayload('START|{{no}}', scope, true)).toBe('START|WO-1');
    expect(() => renderPayload('{"a":', scope, true)).toThrow(/not valid JSON/);
    expect(renderPayload('  ', scope, true)).toBeUndefined();
  });
  it('has functions but no script', () => {
    expect(renderText('{{$uuid}}', {})).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number(renderText('{{$randomInt 3 4}}', {}))).toBeGreaterThanOrEqual(3);
    expect(() => renderText('{{$eval 1+1}}', {})).toThrow(/Unknown template function/);
  });
  it('formats dates', () => {
    expect(formatDate(new Date(2026, 0, 5, 7, 8, 9, 10), 'yyyyMMddHHmmssSSS')).toBe('20260105070809010');
  });
});

describe('condition', () => {
  const s = { n: 12, code: '007', list: ['a', 'b'], o: { b: 1, a: 2 }, at: '2026-01-02T00:00:00Z', nothing: null };
  it.each([
    ['n', 'eq', '12.0', true],
    ['code', 'eq', '7', false],
    ['o', 'eq', '{"a":2,"b":1}', true],
    ['n', 'gt', '9', true],
    ['at', 'gt', '2026-01-01', true],
    ['missing', 'lt', '1', false],
    ['nothing', 'gte', '0', false],
    ['list', 'contains', 'b', true],
    ['list', 'notContains', 'c', true],
    ['code', 'matches', '^\\d{3}$', true],
    ['nothing', 'exists', '', false],
    ['missing', 'notExists', '', true],
    ['n', 'in', '1, 12', true],
    ['list', 'type', 'array', true],
  ])('%s %s %s → %s', (l, op, r, want) => expect(evaluateCondition(c(l, op, r), s).passed).toBe(want));
});

describe('glob', () => {
  it.each([
    ['POST /orders/*', 'POST /orders/1', true],
    ['POST /orders/*', 'POST /orders/1/x', false],
    ['POST /orders/**', 'POST /orders/1/x', true],
    ['line/+/status', 'line/1/status', true],
    ['line/+/status', 'line/1/2/status', false],
    ['line/#', 'line/1/2', true],
    ['a.b', 'axb', false],
    ['', 'anything', true],
  ])('%s ~ %s', (p, v, want) => expect(globMatch(p, v)).toBe(want));
});

describe('schema', () => {
  const fixed = MessageSchema.parse({
    id: 'f',
    name: 'f',
    format: 'fixed',
    fields: [
      { path: 'no', type: 'string', length: 6 },
      { path: 'qty', type: 'integer', length: 4 },
      { path: 'ok', type: 'boolean', length: 1 },
    ],
  });
  it('round-trips fixed-length text', () => {
    expect(encodeWithSchema(fixed, { no: 'A1', qty: 12, ok: 'Y' })).toBe('A1    0012Y');
    expect(decodeWithSchema(fixed, 'A1    0012Y')).toEqual({ no: 'A1', qty: 12, ok: true });
    expect(() => encodeWithSchema(fixed, { no: 'TOOLONG' })).toThrow(/longer than 6/);
  });
  it('round-trips delimited text and refuses a value holding the delimiter', () => {
    const d = MessageSchema.parse({ ...fixed, format: 'delimited' });
    expect(decodeWithSchema(d, encodeWithSchema(d, { no: 'A', qty: 1, ok: true }))).toEqual({
      no: 'A',
      qty: 1,
      ok: true,
    });
    expect(() => encodeWithSchema(d, { no: 'A|B' })).toThrow(/delimiter/);
  });
  it('reports every problem, including inside arrays', () => {
    const s = MessageSchema.parse({
      id: 's',
      name: 's',
      fields: [
        { path: 'no', type: 'string', required: true, pattern: '^WO-' },
        { path: 'items[].qty', type: 'integer', required: true, min: 1 },
        { path: 'state', type: 'string', enumValues: ['A', 'B'] },
      ],
    });
    expect(validateMessage(s, { no: 'X', items: [{ qty: 0 }, {}, { qty: 2 }], state: 'C' })).toHaveLength(4);
    expect(validateMessage(s, { no: 'WO-1', items: [{ qty: 1 }] })).toEqual([]);
  });
});

describe('codec', () => {
  it('writes and reads EUC-KR', () => {
    const k = createCodec({ format: 'text', schemaId: null, encoding: 'euc-kr' }, []);
    expect(k.encode('가A').toString('hex')).toBe('b0a141');
    expect(k.decode(k.encode('작업지시 1'))).toBe('작업지시 1');
    expect(() => k.encode('😀')).toThrow(/EUC-KR/);
  });
  it('keeps broken JSON as text so it can be inspected', () => {
    const j = createCodec({ format: 'json', schemaId: null, encoding: 'utf8' }, []);
    expect(j.decode(Buffer.from('{"a":1'))).toBe('{"a":1');
    expect(j.decode(Buffer.from('{"a":1}'))).toEqual({ a: 1 });
  });
  it('checks hex', () => {
    const h = createCodec({ format: 'hex', schemaId: null, encoding: 'utf8' }, []);
    expect(h.decode(h.encode('02 ff'))).toBe('02FF');
    expect(() => h.encode('0g')).toThrow();
  });
});

describe('mapping', () => {
  it('converts and reports every failing rule', () => {
    const m = Mapping.parse({
      id: 'm',
      name: 'm',
      rules: [
        { target: 'job.id', source: 'orderNo' },
        { target: 'job.qty', source: 'qty', transform: 'number' },
        { target: 'job.state', source: 'st', transform: 'lookup', arg: 'R=READY,*=UNKNOWN' },
        { target: 'line', source: 'L{{source.line}}' },
      ],
    });
    expect(applyMapping(m, { orderNo: 'A', qty: '7', st: 'R', line: 3 })).toEqual({
      job: { id: 'A', qty: 7, state: 'READY' },
      line: 'L3',
    });
    const bad = Mapping.parse({
      ...m,
      rules: [
        { target: 'a', source: 'x', transform: 'number' },
        { target: 'b', source: 'y', transform: 'date' },
      ],
    });
    expect(() => applyMapping(bad, { x: 'q', y: 'z' })).toThrow(/a: .*b: /);
  });
});

describe('integrity', () => {
  const at = (key: string, ts = 0) => ({ key, ts });
  it('finds missing, duplicate, unexpected and reordered messages', () => {
    const r = checkIntegrity(
      [at('1', 10), at('2', 20), at('3', 30), at('4', 40)],
      [at('2', 25), at('1', 26), at('1', 27), at('9'), at('4', 44)],
    );
    expect(r.missing).toEqual(['3']);
    expect(r.duplicates).toEqual([{ key: '1', count: 1 }]);
    expect(r.unexpected).toEqual(['9']);
    expect(r.outOfOrder).toBe(1);
    expect(r.latencies).toEqual([5, 16, 4]);
  });
  it('expects a key sent twice to arrive twice', () => {
    expect(checkIntegrity([at('1'), at('1')], [at('1')]).missing).toEqual(['1']);
    expect(checkIntegrity([at('1'), at('1')], [at('1'), at('1')]).duplicates).toEqual([]);
  });
  it('takes percentiles from sorted values', () => {
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([1, 2, 3, 4], 100)).toBe(4);
    expect(percentile([], 95)).toBe(0);
  });
});

describe('faults', () => {
  it('respects direction, limit and probability', () => {
    const p = new FaultPipeline(() => 0.5);
    p.inject(FaultSpec.parse({ kind: 'drop', direction: 'in', limit: 1 }));
    p.inject(FaultSpec.parse({ kind: 'duplicate', copies: 2, probability: 0.4 }));
    p.inject(FaultSpec.parse({ kind: 'delay', ms: 10, jitterMs: 10 }));
    expect(p.decide('out')).toMatchObject({ drop: false, copies: 1, delayMs: 15, applied: ['delay'] });
    expect(p.decide('in').drop).toBe(true);
    expect(p.decide('in').drop).toBe(false);
  });
  it('corrupts without touching the original', () => {
    const original = { a: { b: 1 } };
    expect(
      corruptPayload(original, [FaultSpec.parse({ kind: 'corrupt', corruptMode: 'field', field: 'a.b', value: 'x' })]),
    ).toEqual({ a: { b: 'x' } });
    expect(original).toEqual({ a: { b: 1 } });
    const cut = corruptPayload(original, [FaultSpec.parse({ kind: 'corrupt', corruptMode: 'truncate' })]);
    expect(() => JSON.parse(cut as string)).toThrow();
  });
});

describe('config', () => {
  it('fills defaults and checks limits', () => {
    const fields = [
      { key: 'port', label: { ko: '', en: 'Port' }, type: 'number' as const, required: true, min: 1, max: 10 },
      { key: 'mode', label: { ko: '', en: 'Mode' }, type: 'select' as const, options: ['a', 'b'], default: 'a' },
    ];
    expect(normalizeConfig(fields, { port: '5' })).toEqual({ config: { port: 5, mode: 'a' }, problems: [] });
    expect(normalizeConfig(fields, { port: 11, mode: 'z' }).problems).toHaveLength(2);
    expect(normalizeConfig(fields, {}).problems).toEqual(['Port is required']);
  });
});

describe('reason of an error', () => {
  it('says why a name with several addresses cannot be reached', async () => {
    const both = [
      { address: '127.0.0.1', family: 4 },
      { address: '127.0.0.2', family: 4 },
    ];
    const lookup = (_: string, __: unknown, done: (e: null, a: typeof both) => void) => done(null, both);
    const socket = net.connect({ host: 'two.test', port: 1, autoSelectFamily: true, lookup: lookup as never });
    const e = await new Promise<Error>((r) => socket.once('error', r));
    // What Node says by itself.
    expect(e.message).toBe('');
    expect(reasonOf(e)).toMatch(/^connect ECONNREFUSED 127\.0\.0\.1:1; connect ECONNREFUSED 127\.0\.0\.2:1$/);
  });
  it('takes the text there is', () => {
    expect(reasonOf(new Error('no'))).toBe('no');
    expect(reasonOf(new AggregateError([], ''))).toBe('AggregateError');
    expect(reasonOf('text')).toBe('text');
    expect(reasonOf(undefined)).toBe('undefined');
  });
});
