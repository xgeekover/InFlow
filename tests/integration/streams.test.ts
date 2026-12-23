import { afterEach, describe, expect, it } from 'vitest';
import type { Events } from '../../src/shared/ipc.ts';
import { type Channel, type FlowGraph, Pipeline } from '../../src/shared/model.ts';
import { startControlPlane } from '../helpers/control-plane.ts';
import { chain, graph } from '../helpers/graph.ts';
import { BROKERS, consume, fresh, postgres, produce, topic } from '../helpers/servers.ts';
import { freePort, HOST, PW } from '../helpers/worker-pool.ts';

let w: Awaited<ReturnType<typeof startControlPlane>>;
afterEach(async () => {
  await w?.stop();
});
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(look: () => Promise<T> | T, good: (v: T) => boolean, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await look();
    if (good(v)) return v;
    if (Date.now() > end) throw new Error(`Still ${JSON.stringify(v)?.slice(0, 600)}`);
    await pause(50);
  }
}
const REAL: Record<string, Partial<Channel>> = {
  kafka: { protocol: 'kafka', realConfig: { brokers: BROKERS[0]! } },
  postgresql: {
    protocol: 'postgresql',
    realConfig: { host: HOST, database: 'inflow', user: 'postgres', password: { $secret: 'pw' } },
  },
  mariadb: {
    protocol: 'mariadb',
    realConfig: { host: HOST, database: 'inflow', user: 'root', password: { $secret: 'pw' } },
  },
  mssql: {
    protocol: 'mssql',
    realConfig: { host: HOST, database: 'master', user: 'sa', password: { $secret: 'pw' }, tlsVerify: false },
  },
  oracle: {
    protocol: 'oracle',
    realConfig: { host: HOST, service: 'FREEPDB1', user: 'system', password: { $secret: 'pw' } },
  },
};
async function setup(...channels: string[]) {
  w = await startControlPlane();
  w.secrets.set('pw', PW);
  await w.save('environments', { id: 'real', name: 'Real', mode: 'real' });
  await w.save('environments', { id: 'sim', name: 'Sim', mode: 'simulation' });
  for (const id of channels) {
    await w.save('systems', { id, name: id, role: 'X' });
    await w.save('channels', { id, systemId: id, name: id, ...REAL[id] } as Partial<Channel>);
  }
}
const pipe = (id: string, g: FlowGraph, extra: Partial<Pipeline> = {}) =>
  w.save('pipelines', Pipeline.parse({ id, name: id, environmentId: 'real', graph: g, commitMs: 100, ...extra }));
const status = async (id: string) => (await w.invoke('monitor.now', null)).streams.find((s) => s.pipelineId === id);
const start = (pipelineId: string, sinceTs: number | null = null) =>
  w.invoke('pipeline.start', { pipelineId, sinceTs });
const drained = (id: string, n: number) =>
  until(
    () => status(id),
    (s) => s!.counters.delivered >= n && s!.inFlight === 0,
  );
const numbers = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ seq: from + i, qty: i % 10 }));

describe('event streams on real servers', () => {
  it('moves everything from Kafka to Kafka and a database, with several readers', async () => {
    await setup('kafka', 'postgresql');
    const [input, output] = [await topic('in', 4), await topic('out', 4)];
    const db = await postgres();
    const table = fresh('orders');
    await db.query(`CREATE TABLE ${table} (seq int primary key, qty int)`);
    await produce(input, numbers(6000));
    await pipe(
      'p',
      graph(
        {
          s: ['source', { channelId: 'kafka', address: input, from: 'earliest', groupId: fresh('g') }],
          t: ['transform', { template: '{"seq": {{payload.seq}}, "qty": {{payload.qty}}, "from": "flow"}' }],
          k: [
            'sink',
            { channelId: 'kafka', operation: 'produce', address: output, params: { key: '{{payload.seq}}' } },
          ],
          d: [
            'sink',
            {
              channelId: 'postgresql',
              operation: 'execute',
              address: `INSERT INTO ${table} VALUES ($1, $2) ON CONFLICT DO NOTHING`,
              payload: '[{{payload.seq}}, {{payload.qty}}]',
            },
          ],
        },
        ['s>t', 't>k', 't>d'],
      ),
      { workers: 2 },
    );
    const { runId } = await start('p');
    const s = await drained('p', 12_000);
    expect(s).toMatchObject({ state: 'running', reason: '', counters: { read: 6000, dead: 0, dropped: 0 } });
    await w.invoke('pipeline.stop', { pipelineId: 'p', mode: 'drain' });
    const out = await consume(output, 6000);
    expect(out).toHaveLength(6000);
    expect(new Set(out.map((m) => m.value.seq)).size).toBe(6000);
    expect(out[0]!.value.from).toBe('flow');
    expect(Number((await db.query(`SELECT count(*) n FROM ${table}`)).rows[0].n)).toBe(6000);
    await db.query(`DROP TABLE ${table}`);
    await db.end();
    const { run } = await w.invoke('run.get', { runId });
    expect(run).toMatchObject({ kind: 'pipeline', status: 'passed' });
    expect(run.summary!.metrics).toMatchObject({ delivered: 12_000, dead: 0 });
    expect((await w.invoke('trace.query', { runId, limit: 5 })).total).toBeGreaterThan(0);
  });

  it('loses nothing in a crash, continues where it was, and can go back in time', async () => {
    await setup('kafka');
    const [input, output] = [await topic('in'), await topic('out')];
    await produce(input, numbers(20_000));
    const middle = Date.now() + 1;
    await pipe(
      'p',
      chainOf(['source', { channelId: 'kafka', address: input, from: 'earliest', groupId: fresh('g') }], {
        channelId: 'kafka',
        operation: 'produce',
        address: output,
      }),
    );
    await start('p');
    await until(
      () => status('p'),
      (s) => s!.counters.delivered > 1000,
    );
    await w.data.crash('pipeline:p');
    const back = await until(
      () => status('p'),
      (s) => s!.restarts === 1 && s!.state === 'running',
    );
    expect(back!.counters.dead).toBe(0);
    expect((await w.invoke('pipeline.stop', { pipelineId: 'p', mode: 'drain' })).complete).toBe(true);
    const first = await consume(output, 20_000);
    expect(new Set(first.map((m) => m.value.seq)).size).toBe(20_000);

    await pause(20);
    await produce(input, numbers(500, 20_000));
    await start('p');
    // Goes on after the last one, without what was done already.
    const next = await drained('p', 500);
    expect(next!.counters.read).toBe(500);
    await w.invoke('pipeline.stop', { pipelineId: 'p' });
    await start('p', middle);
    const again = await drained('p', 500);
    expect(again!.counters.read).toBe(500);
  });

  it('waits for a target that is away and goes on by itself', async () => {
    await setup('kafka');
    const input = await topic('in');
    const port = freePort();
    await w.save('systems', { id: 'mes', name: 'MES', role: 'MES' });
    await w.save('channels', {
      id: 'mes',
      systemId: 'mes',
      name: 'MES',
      protocol: 'tcp',
      realConfig: { host: '127.0.0.1', port },
      virtualConfig: { port },
    } as Partial<Channel>);
    await pipe(
      'p',
      chainOf(['source', { channelId: 'kafka', address: input, from: 'earliest' }], {
        channelId: 'mes',
        operation: 'send',
      }),
    );
    await produce(input, numbers(200));
    await start('p');
    const s = await until(
      () => status('p'),
      (x) => x!.state === 'waiting',
    );
    expect(s!.reason).toMatch(/ECONNREFUSED/);
    expect(s!.counters.dead).toBe(0);
    // The simulated MES comes up in the meantime.
    await w.invoke('simulator.start', { channelId: 'mes', environmentId: 'sim' });
    const ok = await drained('p', 200);
    expect(ok).toMatchObject({ state: 'running', counters: { dead: 0 } });
  });

  it('skips nothing when it begins at the end and dies before the first event is delivered', async () => {
    await setup('kafka');
    const input = await topic('in', 2);
    await produce(input, numbers(10));
    const port = freePort();
    await w.save('systems', { id: 'mes', name: 'MES', role: 'MES' });
    await w.save('channels', {
      id: 'mes',
      systemId: 'mes',
      name: 'MES',
      protocol: 'tcp',
      realConfig: { host: '127.0.0.1', port },
      virtualConfig: { port },
    } as Partial<Channel>);
    await pipe(
      'p',
      chainOf(['source', { channelId: 'kafka', address: input, from: 'latest', groupId: fresh('g') }], {
        channelId: 'mes',
        operation: 'send',
      }),
    );
    await start('p');
    await produce(input, numbers(50, 10));
    await until(
      () => status('p'),
      (s) => s!.counters.read === 50,
    );
    await w.data.crash('pipeline:p');
    await produce(input, numbers(100, 60));
    await until(
      () => status('p'),
      (s) => s!.restarts === 1 && s!.counters.read === 200,
    );
    await w.invoke('simulator.start', { channelId: 'mes', environmentId: 'sim' });
    // Neither the ten from before the start nor anything after it is missing or too much.
    expect((await drained('p', 150))!.counters.delivered).toBe(150);
  });

  it.each(['postgresql', 'mariadb', 'mssql', 'oracle'])(
    'reads a growing table of %s and writes it to another one',
    async (db) => {
      await setup('kafka', db);
      const [from, to] = [fresh('a'), fresh('b')];
      const sql = {
        postgresql: {
          t: (n: string) => `CREATE TABLE ${n} (id int primary key, name text)`,
          ins: `INSERT INTO ${to} VALUES ($1, $2)`,
          bind: '[{{payload.id}}, "{{payload.name}}"]',
          q: `SELECT id, name FROM ${from} WHERE id > $1 ORDER BY id LIMIT 200`,
        },
        mariadb: {
          t: (n: string) => `CREATE TABLE ${n} (id int primary key, name varchar(50))`,
          ins: `INSERT INTO ${to} VALUES (?, ?)`,
          bind: '[{{payload.id}}, "{{payload.name}}"]',
          q: `SELECT id, name FROM ${from} WHERE id > ? ORDER BY id LIMIT 200`,
        },
        mssql: {
          t: (n: string) => `CREATE TABLE ${n} (id int primary key, name nvarchar(50))`,
          ins: `INSERT INTO ${to} VALUES (@id, @name)`,
          bind: '{{payload}}',
          q: `SELECT TOP 200 id, name FROM ${from} WHERE id > @cursor ORDER BY id`,
        },
        oracle: {
          t: (n: string) => `CREATE TABLE ${n} (id number primary key, name varchar2(50 char))`,
          ins: `INSERT INTO ${to} VALUES (:id, :name)`,
          bind: '{"id": {{payload.ID}}, "name": "{{payload.NAME}}"}',
          q: `SELECT id, name FROM ${from} WHERE id > :cursor ORDER BY id FETCH FIRST 200 ROWS ONLY`,
        },
      }[db]!;
      const run = async (address: string, payload = '') => {
        await w.save('scenarios', {
          id: 'sql',
          name: 'sql',
          graph: chain({ a: ['action', { channelId: db, operation: 'execute', address, payload }] }),
        });
        const r = await w.execute('sql', 'real');
        expect(r.error).toBe('');
      };
      const fill = async (a: number, b: number) => {
        const loop = graph(
          {
            s: ['start'],
            l: ['loop', { count: b - a, concurrency: 8 }],
            a: [
              'action',
              {
                channelId: db,
                operation: 'execute',
                address: sql.ins.replace(to, from),
                payload: sql.bind
                  .replace(/payload\.(id|ID)/, `loop.index`)
                  .replace(/"\{\{payload\.\w+\}\}"/, '"이름"')
                  .replace('{{payload}}', '{"id": {{loop.index}}, "name": "이름"}'),
              },
            ],
            e: ['end'],
          },
          ['s>l', 'l:body>a', 'a>l', 'l:done>e'],
        );
        await w.save('scenarios', { id: `fill`, name: 'fill', graph: loop });
        expect((await w.execute('fill', 'real')).error).toBe('');
      };
      await run(sql.t(from));
      await run(sql.t(to));
      await fill(0, 300);
      const key = db === 'oracle' ? 'ID' : 'id';
      await pipe(
        'p',
        chainOf(['source', { channelId: db, query: sql.q, cursorField: key, cursorStart: '-1', pollMs: 100 }], {
          channelId: db,
          operation: 'execute',
          address: sql.ins,
          payload: sql.bind,
        }),
      );
      await start('p');
      const s = await drained('p', 300);
      expect(s!.counters).toMatchObject({ dead: 0, delivered: 300 });
      await w.invoke('pipeline.stop', { pipelineId: 'p' });
      // The position is kept: nothing is read twice, or the primary key would refuse it.
      await start('p');
      await pause(500);
      expect((await status('p'))!.counters).toMatchObject({ read: 0, dead: 0 });
      await w.invoke('pipeline.stop', { pipelineId: 'p' });
      await run(`DROP TABLE ${from}`);
      await run(`DROP TABLE ${to}`);
    },
  );

  it.each(['mqtt', 'tcp', 'websocket', 'rest'])('keeps what %s pushes on disk before it answers', async (protocol) => {
    await setup('kafka');
    const output = await topic('out');
    const port = freePort();
    const virtual: Record<string, Record<string, unknown>> = {
      mqtt: { url: `mqtt://${HOST}:1883`, subscribe: `${fresh('q')}/#`, qos: 1 },
      tcp: { port },
      websocket: { port },
      rest: { port },
    };
    const push = protocol === 'mqtt';
    await w.save('systems', { id: 'plc', name: 'PLC', role: 'PLC' });
    await w.save('channels', {
      id: 'plc',
      systemId: 'plc',
      name: 'PLC',
      protocol,
      realConfig: {
        ...virtual,
        tcp: { host: '127.0.0.1', port },
        websocket: { url: `ws://127.0.0.1:${port}` },
        rest: { baseUrl: `http://127.0.0.1:${port}` },
      }[protocol],
      virtualConfig: virtual[protocol],
    } as Partial<Channel>);
    await pipe(
      'p',
      chainOf(['source', { channelId: 'plc', listen: !push }], {
        channelId: 'kafka',
        operation: 'produce',
        address: output,
      }),
    );
    await start('p');
    const prefix = String(virtual.mqtt!.subscribe).slice(0, -2);
    await w.save('loadTests', {
      id: 'l',
      name: 'l',
      channelId: 'plc',
      operation: protocol === 'mqtt' ? 'publish' : protocol === 'rest' ? 'request' : 'send',
      address: protocol === 'mqtt' ? `${prefix}/a` : protocol === 'rest' ? '/events' : '',
      ...(protocol === 'rest' ? { params: { method: 'POST' } } : {}),
      stages: [{ seconds: 1, rate: 500 }],
      startRate: 500,
    } as never);
    const { runId } = await w.invoke('load.start', { loadTestId: 'l', environmentId: 'real' });
    const done = await w.finished(runId);
    expect(done).toMatchObject({ status: 'passed', error: '' });
    const { metrics } = (await w.invoke('run.get', { runId })).run.summary!;
    expect(metrics!.ok).toBeGreaterThan(400);
    await drained('p', metrics!.ok!);
    const out = await consume(output, metrics!.ok!);
    expect(new Set(out.map((m) => m.value.seq)).size).toBe(metrics!.ok);
  });

  it('puts what a target refuses aside, and sends it again on request', async () => {
    await setup('kafka', 'postgresql');
    const input = await topic('in', 1);
    const db = await postgres();
    const table = fresh('t');
    await db.query(`CREATE TABLE ${table} (seq int primary key, qty int check (qty <> 3))`);
    await pipe(
      'p',
      chainOf(['source', { channelId: 'kafka', address: input, from: 'earliest' }], {
        channelId: 'postgresql',
        operation: 'execute',
        address: `INSERT INTO ${table} VALUES ($1, $2)`,
        payload: '[{{payload.seq}}, {{payload.qty}}]',
        retry: { attempts: 2, delayMs: 10, backoff: 1 },
      }),
    );
    await produce(input, numbers(100));
    await start('p');
    await until(
      () => status('p'),
      (s) => s!.counters.delivered === 90 && s!.counters.dead === 10,
    );
    const list = await w.invoke('dlq.list', { pipelineId: 'p', limit: 5 });
    expect(list.total).toBe(10);
    expect(list.items[0]).toMatchObject({ status: 'dead', attempts: 2, payload: { qty: 3 } });
    expect(list.items[0]!.error).toMatch(/check constraint/);
    expect((await w.invoke('dlq.remove', { pipelineId: 'p', ids: [list.items[0]!.id] })).count).toBe(1);
    await db.query(`ALTER TABLE ${table} DROP CONSTRAINT ${table}_qty_check`);
    expect((await w.invoke('dlq.retry', { pipelineId: 'p', ids: null })).count).toBe(9);
    await until(
      async () => (await w.invoke('dlq.list', { pipelineId: 'p' })).total,
      (n) => n === 0,
    );
    expect(Number((await db.query(`SELECT count(*) n FROM ${table}`)).rows[0].n)).toBe(99);
    await db.query(`DROP TABLE ${table}`);
    await db.end();
  });

  it('ends one stream that uses too much memory, while another goes on', async () => {
    await setup('kafka');
    const [input, output] = [await topic('in', 1), await topic('out', 1)];
    await pipe(
      'good',
      chainOf(['source', { channelId: 'kafka', address: input, from: 'earliest' }], {
        channelId: 'kafka',
        operation: 'produce',
        address: output,
      }),
    );
    // Keeps every text it has seen in a window that never closes.
    await pipe(
      'greedy',
      graph(
        {
          s: ['source', { channelId: 'kafka', address: input, from: 'earliest' }],
          x: [
            'window',
            {
              key: 'payload.seq',
              by: 'time',
              ms: 86_400_000,
              maxKeys: 100_000,
              aggregates: [{ as: 'v', fn: 'last', field: 'payload.text' }],
            },
          ],
          k: ['sink', { channelId: 'kafka', operation: 'produce', address: output }],
        },
        ['s>x', 'x>k'],
      ),
      { memoryMb: 64, queueSize: 100_000 },
    );
    await start('good');
    await start('greedy');
    await produce(
      input,
      Array.from({ length: 8000 }, (_, i) => ({ seq: i, text: `${i}`.repeat(4000) })),
      40,
    );
    // The reason is cleared as soon as the worker is back, so both are looked for in the same status.
    await until(
      () => status('greedy'),
      (s) => s!.restarts > 0 && /memory/.test(s!.reason),
    );
    const ok = await drained('good', 8000);
    expect(ok).toMatchObject({ restarts: 0, state: 'running' });
  });

  it('starts a workflow for a batch of events and never one for each', async () => {
    await setup('kafka');
    const input = await topic('in', 1);
    await w.save('workflows', {
      id: 'wf',
      name: 'wf',
      graph: chain({ s: ['set', { values: { n: '{{input.events.length}}' } }] }),
      output: '{{n}}',
    } as never);
    await pipe(
      'p',
      graph(
        {
          s: ['source', { channelId: 'kafka', address: input, from: 'earliest' }],
          t: ['trigger', { workflowId: 'wf', batchSize: 100, lingerMs: 200 }],
        },
        ['s>t'],
      ),
    );
    await produce(input, numbers(1000));
    await start('p');
    await drained('p', 1000);
    const runs = await until(
      () => w.invoke('run.list', { kind: 'workflow', limit: 100 }),
      (r) => r.items.length >= 10 && r.items.every((x) => x.status === 'passed'),
    );
    expect(runs.items.reduce((n, r) => n + Number(r.summary!.output), 0)).toBe(1000);
    expect(runs.total).toBeLessThan(20);
    expect(
      w.events.filter((e) => e.name === 'run.finished' && (e.data as Events['run.finished']).kind === 'workflow')
        .length,
    ).toBe(runs.total);
  });
});

function chainOf(source: [string, Record<string, unknown>], sink: Record<string, unknown>): FlowGraph {
  return graph({ s: source as never, k: ['sink', sink] }, ['s>k']);
}
