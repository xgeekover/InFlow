import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatCsv, fromRows, parseCsv } from '../../src/core/csv.ts';
import { Histogram } from '../../src/core/histogram.ts';
import { Progress } from '../../src/stream/progress.ts';
import { BoundedQueue } from '../../src/stream/queue.ts';
import { StreamStore } from '../../src/stream/store.ts';
import { graph } from '../helpers/graph.ts';
import { memoryWorld, stream, until } from '../helpers/stream.ts';

const SINK = { channelId: 'ch', operation: 'put' };
const simple = (sink: Record<string, unknown> = {}) =>
  graph({ in: ['source', { channelId: 'ch' }], out: ['sink', { ...SINK, ...sink }] }, ['in>out']);
const ids = (d: { payload: unknown }[]) => d.map((x) => (x.payload as { id: number }).id);
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('bounded queue', () => {
  it('never holds more than its limit, whoever puts and takes', async () => {
    const q = new BoundedQueue<number>(10);
    const got: number[] = [];
    const taking = (async () => {
      while (got.length < 1000) {
        got.push(...(await q.take(1 + (got.length % 7))));
        if (got.length % 3 === 0) await wait(0);
      }
    })();
    const putting = range(4).map(async (p) => {
      for (let i = 0; i < 250; i++) {
        const w = q.put(p * 1000 + i);
        if (w !== true) await w;
        expect(q.size).toBeLessThanOrEqual(10);
      }
    });
    await Promise.all([taking, ...putting]);
    expect(q.peak).toBe(10);
    // Everyone's own order is kept.
    for (const p of range(4))
      expect(got.filter((x) => Math.floor(x / 1000) === p).map((x) => x % 1000)).toEqual(range(250));
  });
  it('waits a moment for more', async () => {
    const q = new BoundedQueue<number>(10);
    setTimeout(() => q.put(1), 5);
    setTimeout(() => q.put(2), 15);
    expect(await q.take(5, 60)).toEqual([1, 2]);
    q.close();
    expect(await q.take(5)).toEqual([]);
  });
});

describe('progress', () => {
  it('moves only over a gapless run of finished events', () => {
    const p = new Progress();
    const [a, b, c] = ['1', '2', '3'].map((x) => p.begin('a', x));
    c!.done();
    b!.done();
    expect(p.take()).toEqual({});
    a!.hold();
    a!.done();
    expect(p.take()).toEqual({});
    a!.done();
    expect(p.take()).toEqual({ a: '3' });
    expect(p.take()).toEqual({});
  });
});

describe('histogram and CSV', () => {
  it('estimates percentiles within 5 %', () => {
    const h = new Histogram();
    for (let i = 1; i <= 10_000; i++) h.record(i / 10);
    const s = new Histogram().add(h.drain()).summary();
    expect(Math.abs(s.p50 - 500) / 500).toBeLessThan(0.05);
    expect(Math.abs(s.p99 - 990) / 990).toBeLessThan(0.05);
    expect(s).toMatchObject({ count: 10_000, max: 1000 });
    expect(h.count).toBe(0);
  });
  it('reads back what it wrote', () => {
    const rows = [['a,b', 'say "x"', '줄\n바꿈', ' space', '']];
    expect(parseCsv(formatCsv(rows))).toEqual(rows);
    expect(parseCsv('a;b\n1;2\n\n3;', ';')).toEqual([
      ['a', 'b'],
      ['1', '2'],
      ['3', ''],
    ]);
    expect(fromRows([['id'], ['7']], true)).toEqual([{ id: '7' }]);
    expect(() => parseCsv('"open')).toThrow();
  });
});

describe('stream store', () => {
  it('keeps the inbox, positions and dead letters', () => {
    const s = new StreamStore(join(mkdtempSync(join(tmpdir(), 'fc-')), 's.db'));
    s.receive(
      range(10).map((i) => ({ ts: i, operation: 'm', address: 'a', headers: '{}', payload: Buffer.from([i]) })),
    );
    expect(s.next(4, 3).map((r) => r.id)).toEqual([5, 6, 7]);
    expect(s.before(3)).toBe(3);
    expect(s.before(99)).toBe(10);
    expect(s.forget(8, 5)).toBe(5);
    expect(s.waiting(8)).toBe(2);
    s.savePositions({ a: '7' });
    expect(s.position('a')).toBe('7');
    s.bury({ nodeId: 'n', error: '100% wrong', attempts: 2, origin: 'o', event: '{}' });
    expect(s.dead(10, 0, '100%').total).toBe(1);
    expect(s.dead(10, 0, '1%w').total).toBe(0);
    expect(s.requestRetry(null)).toBe(1);
    expect(s.takeRetries(5)).toHaveLength(1);
    expect(s.removeDead(null)).toBe(0);
    s.releaseRetries();
    expect(s.removeDead([1])).toBe(1);
    s.close();
  });
});

describe('event stream', () => {
  it('delivers everything in order, in batches, and saves its position', async () => {
    const { world, adapter } = memoryWorld();
    world.push(5000);
    const { runtime } = stream(adapter, { graph: simple() });
    await runtime.start();
    expect(await runtime.stop('drain', 5000)).toEqual({ complete: true });
    expect(ids(world.delivered)).toEqual(range(5000));
    expect(world.committed.get('0')).toBe(5000);
    expect(Math.max(...world.batches)).toBe(200);
  });

  it('stops reading when an output is slow, instead of filling the memory', async () => {
    const { world, adapter } = memoryWorld();
    world.push(100_000);
    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    world.receive = async () => {
      await gate;
      return undefined;
    };
    const { runtime } = stream(adapter, { graph: simple({ batchSize: 10 }), queueSize: 100 });
    await runtime.start();
    await wait(300);
    const s = runtime.now();
    expect(s.queues.out).toEqual({ size: 100, peak: 100, limit: 100 });
    // One batch on its way, a full queue, and one event that waits to get in.
    expect(s.counters.read).toBeLessThanOrEqual(112);
    expect(world.handed).toBeLessThanOrEqual(500);
    expect(world.committed.size).toBe(0);
    open();
    await runtime.stop('drain', 10_000);
    expect(world.delivered).toHaveLength(100_000);
    expect(runtime.now().queues.out!.peak).toBe(100);
  });

  it('filters, routes, transforms and drops what comes twice', async () => {
    const { world, adapter } = memoryWorld();
    world.push(100, (i) => ({ id: i % 50, qty: i }));
    const { runtime } = stream(adapter, {
      graph: graph(
        {
          in: ['source', { channelId: 'ch' }],
          f: ['filter', { when: { items: [{ left: 'payload.id', op: 'gte', right: '10' }] } }],
          d: ['dedupe', { key: 'payload.id' }],
          r: ['route', { when: { items: [{ left: 'payload.id', op: 'lt', right: '20' }] } }],
          t: ['transform', { template: '{"id": {{payload.id}}, "low": true}' }],
          a: ['sink', { ...SINK, address: 'low' }],
          b: ['sink', { ...SINK, address: 'high' }],
        },
        ['in>f', 'f>d', 'd>r', 'r:true>t', 't>a', 'r:false>b'],
      ),
    });
    await runtime.start();
    await runtime.stop('drain', 5000);
    const at = (address: string) => world.delivered.filter((x) => x.address === address);
    expect(at('low').map((x) => x.payload)).toEqual(range(10).map((i) => ({ id: 10 + i, low: true })));
    expect(at('high')).toHaveLength(30);
    expect(runtime.now().counters).toMatchObject({ read: 100, delivered: 40, filtered: 20, duplicates: 40 });
    expect(world.committed.get('0')).toBe(100);
  });

  it('adds up windows and holds the position until the result is delivered', async () => {
    const { world, adapter } = memoryWorld();
    world.push(25, (i) => ({ line: i % 2 ? 'B' : 'A', qty: i }));
    const { runtime } = stream(adapter, {
      graph: graph(
        {
          in: ['source', { channelId: 'ch' }],
          w: [
            'window',
            {
              key: 'payload.line',
              by: 'count',
              count: 10,
              aggregates: [
                { as: 'n', fn: 'count' },
                { as: 'sum', fn: 'sum', field: 'payload.qty' },
                { as: 'max', fn: 'max', field: 'payload.qty' },
                { as: 'first', fn: 'first', field: 'payload.qty' },
              ],
            },
          ],
          out: ['sink', SINK],
        },
        ['in>w', 'w>out'],
      ),
    });
    await runtime.start();
    await until(() => world.delivered.length === 2);
    await wait(120);
    expect(world.delivered[0]!.payload).toMatchObject({ key: 'A', n: 10, sum: 90, max: 18, first: 0 });
    // Five events are still in open windows, so nothing behind the first of them is given up.
    expect(world.committed.get('0')).toBe(20);
    await runtime.stop('stop', 5000);
    expect(world.delivered).toHaveLength(4);
    expect(world.committed.get('0')).toBe(25);
  });

  it('waits out an outage without losing or burying anything', async () => {
    const { world, adapter } = memoryWorld();
    world.push(1000);
    let down = true;
    world.receive = async () => {
      if (down) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      return undefined;
    };
    const { runtime, errors } = stream(adapter, { graph: simple({ retry: { attempts: 1, delayMs: 1, backoff: 1 } }) });
    await runtime.start();
    world.open = () => {
      if (down) throw new Error('connect ECONNREFUSED');
    };
    await wait(400);
    expect(runtime.now()).toMatchObject({ state: 'waiting', counters: { dead: 0, delivered: 0 } });
    down = false;
    await runtime.stop('drain', 10_000);
    expect(ids(world.delivered)).toEqual(range(1000));
    expect(runtime.now().counters.reconnects).toBeGreaterThan(0);
    // One outage is one error, however often it was tried.
    expect(errors).toEqual([{ nodeId: 'out', text: 'connect ECONNREFUSED', count: 1, outage: true }]);
  });

  it('tells of a source that is away from the start, once', async () => {
    const { world, adapter } = memoryWorld();
    world.push(10);
    let down = true;
    const { createLog } = adapter as { createLog: (...args: unknown[]) => unknown };
    Object.assign(adapter, {
      createLog: (...args: unknown[]) => {
        if (down) throw new Error('connect ECONNREFUSED');
        return createLog(...args);
      },
    });
    const { runtime, errors, stats } = stream(adapter, { graph: simple() });
    await runtime.start();
    await until(() => stats.length > 0);
    expect(stats.at(-1)).toMatchObject({ state: 'waiting', away: ['in'] });
    down = false;
    await until(() => world.delivered.length === 10);
    await runtime.stop('drain', 5000);
    expect(errors).toEqual([{ nodeId: 'in', text: 'connect ECONNREFUSED', count: 1, outage: true }]);
    expect(runtime.now().away).toEqual([]);
  });

  it('tells once of a server that takes connections and never answers, beside each event that it cost', async () => {
    const { world, adapter } = memoryWorld();
    world.push(2);
    let hangs = true;
    world.receive = async () => {
      if (hangs) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      return undefined;
    };
    const { runtime, errors } = stream(adapter, {
      graph: simple({ batchSize: 1, retry: { attempts: 1, delayMs: 1, backoff: 1 } }),
    });
    await runtime.start();
    await until(() => runtime.now().counters.dead === 1, 20_000);
    // The next one meets the same silence.
    await wait(700);
    expect(runtime.now()).toMatchObject({ state: 'waiting', away: ['out'] });
    hangs = false;
    await until(() => world.delivered.length === 1);
    expect(runtime.now()).toMatchObject({ state: 'running', away: [] });
    await runtime.stop('stop', 1000);
    expect(errors.map((e) => [e.text, e.count, e.outage])).toEqual([
      ['socket hang up', 1, true],
      ['socket hang up', 1, undefined],
    ]);
  }, 30_000);

  it('isolates a bad event, buries it and tries it again on request', async () => {
    const { world, adapter } = memoryWorld();
    world.push(300);
    let strict = true;
    // Refuses the whole batch, as a database transaction does.
    world.receive = async (ops) => {
      if (strict && ops.some((o) => (o.payload as { id: number }).id === 137)) throw new Error('value too long');
      return undefined;
    };
    const { runtime, errors } = stream(adapter, { graph: simple({ retry: { attempts: 2, delayMs: 1, backoff: 1 } }) });
    await runtime.start();
    await until(() => world.committed.get('0') === 300);
    expect(ids(world.delivered)).toEqual(range(300).filter((i) => i !== 137));
    expect(runtime.now().counters.dead).toBe(1);
    const store = (runtime as unknown as { store: StreamStore }).store;
    const { items } = store.dead(10, 0, '');
    expect(items).toMatchObject([{ nodeId: 'out', error: 'value too long', attempts: 2, origin: '0:137' }]);
    store.requestRetry(null);
    await wait(1300);
    expect(store.dead(10, 0, '').items).toMatchObject([{ status: 'dead', attempts: 4 }]);
    strict = false;
    store.requestRetry([items[0]!.id]);
    await until(() => world.delivered.length === 300);
    await until(() => store.dead(10, 0, '').total === 0);
    await runtime.stop('stop', 1000);
    expect(errors.map((e) => [e.nodeId, e.text])).toEqual([
      ['out', 'value too long'],
      ['out', 'value too long'],
    ]);
  });

  it('stops at the bad event when it must not be skipped, and keeps the position before it', async () => {
    const { world, adapter } = memoryWorld();
    world.push(50);
    world.receive = async (ops) => {
      if (ops.some((o) => (o.payload as { id: number }).id === 20)) throw new Error('no');
      return undefined;
    };
    const { runtime } = stream(adapter, {
      graph: simple({ batchSize: 1, onExhausted: 'stop', retry: { attempts: 1, delayMs: 1, backoff: 1 } }),
    });
    await runtime.start();
    expect(await runtime.ended).toMatch(/no$/);
    await runtime.stop('stop', 200);
    expect(world.committed.get('0')).toBe(20);
  });

  it('never puts more aside than allowed', async () => {
    const { world, adapter } = memoryWorld();
    world.push(50);
    world.receive = async (ops) => ops.map(() => new Error('refused'));
    const { runtime } = stream(adapter, {
      graph: simple({ retry: { attempts: 1, delayMs: 1, backoff: 1 } }),
      dlqSize: 10,
    });
    await runtime.start();
    expect(await runtime.ended).toMatch(/full/);
    await runtime.stop('stop', 200);
    expect(world.committed.get('0')).toBe(10);
  });

  it('keeps the order of a key across several lanes', async () => {
    const { world, adapter } = memoryWorld();
    world.push(2000, (i) => ({ id: i, eq: i % 13 }));
    world.receive = async () => {
      await wait(Math.random() * 3);
      return undefined;
    };
    const { runtime } = stream(adapter, { graph: simple({ lanes: 8, laneKey: 'payload.eq', batchSize: 20 }) });
    await runtime.start();
    await runtime.stop('drain', 10_000);
    for (const eq of range(13)) {
      const own = ids(world.delivered.filter((d) => (d.payload as { eq: number }).eq === eq));
      expect(own).toEqual([...own].sort((a, b) => a - b));
    }
    expect(world.delivered).toHaveLength(2000);
  });

  it('survives faults of a test: nothing lost, extra copies only where asked for', async () => {
    const { world, adapter } = memoryWorld();
    const { runtime } = stream(adapter, { graph: simple({ batchSize: 50 }) });
    await runtime.start();
    const fault = (kind: string, extra: object) =>
      runtime.inject({
        nodeId: 'out',
        spec: {
          kind,
          direction: 'both',
          probability: 1,
          limit: 0,
          ms: 0,
          jitterMs: 0,
          copies: 1,
          status: '500',
          corruptMode: 'garble',
          field: '',
          value: '',
          ...extra,
        } as never,
      });
    fault('drop', { limit: 30 });
    fault('error', { limit: 5 });
    world.push(200);
    await until(() => world.delivered.length === 200, 10_000);
    fault('duplicate', { limit: 7 });
    world.push(50);
    await until(() => world.delivered.length === 257);
    fault('disconnect', { ms: 300 });
    world.push(200);
    await runtime.stop('drain', 20_000);
    const got = ids(world.delivered);
    expect(new Set(got).size).toBe(450);
    expect(got.length).toBe(457);
    expect(runtime.now().counters.dead).toBe(0);
  });

  it('starts workflows with batches and waits until they are accepted', async () => {
    const { world, adapter } = memoryWorld();
    world.push(250);
    const started: { input: { count: number }; requestKey: string }[] = [];
    let failures = 2;
    const { runtime } = stream(
      adapter,
      {
        graph: graph(
          {
            in: ['source', { channelId: 'ch' }],
            w: ['trigger', { workflowId: 'wf', batchSize: 100, lingerMs: 20, maxPending: 1 }],
          },
          ['in>w'],
        ),
      },
      {
        startWorkflows: async (r) => {
          if (failures-- > 0) throw new Error('the line is full');
          started.push(...(r as typeof started));
        },
      },
    );
    await runtime.start();
    await runtime.stop('drain', 10_000);
    expect(started.map((s) => s.input.count)).toEqual([100, 100, 50]);
    expect(new Set(started.map((s) => s.requestKey)).size).toBe(3);
    expect(world.committed.get('0')).toBe(250);
  });

  it('holds a rate', async () => {
    const { world, adapter } = memoryWorld();
    world.push(5000);
    const { runtime } = stream(adapter, {
      graph: graph({ in: ['source', { channelId: 'ch' }], t: ['throttle', { perSecond: 1000 }], out: ['sink', SINK] }, [
        'in>t',
        't>out',
      ]),
    });
    await runtime.start();
    await wait(1000);
    await runtime.stop('stop', 1000);
    expect(world.delivered.length).toBeGreaterThan(800);
    expect(world.delivered.length).toBeLessThan(1700);
  });
});
