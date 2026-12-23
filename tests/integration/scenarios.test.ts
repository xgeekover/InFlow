import { afterEach, describe, expect, it } from 'vitest';
import type { Events } from '../../src/shared/ipc.ts';
import type { Channel } from '../../src/shared/model.ts';
import { behavior, rule } from '../helpers/bench.ts';
import { startControlPlane } from '../helpers/control-plane.ts';
import { chain, graph } from '../helpers/graph.ts';
import { freePort, HOST } from '../helpers/worker-pool.ts';

let w: Awaited<ReturnType<typeof startControlPlane>>;
afterEach(async () => {
  await w?.stop();
});
const eq = (left: string, right: string) => ({ left, op: 'eq', right });

/** ERP → MES over REST, with MES reporting to a database in the hybrid test. */
async function setup() {
  w = await startControlPlane();
  const port = freePort();
  await w.save('systems', { id: 'mes', name: 'MES', role: 'MES' });
  await w.save('systems', { id: 'db', name: 'DB', role: 'DB' });
  await w.save('channels', {
    id: 'orders',
    systemId: 'mes',
    name: 'Orders',
    protocol: 'rest',
    realConfig: { baseUrl: '{{env.MES}}' },
    virtualConfig: { port },
    ...behavior(
      rule('POST /orders', [
        { type: 'reply', status: '201', payload: '{"no":"{{request.payload.no}}","state":"ACCEPTED"}' },
      ]),
    ),
  });
  await w.save('environments', { id: 'sim', name: 'Simulation', mode: 'simulation' });
  const call = {
    channelId: 'orders',
    operation: 'request',
    params: { method: 'POST' },
    address: '/orders',
    payload: '{"no":"WO-{{loop.index}}"}',
    assertions: [eq('status', '201'), eq('payload.state', 'ACCEPTED')],
  };
  return { port, call };
}
const loopOf = (count: number, concurrency: number, body: Record<string, unknown>) =>
  graph(
    {
      s: ['start'],
      l: ['loop', { count, concurrency }],
      a: ['action', body],
      v: ['verify', { fromChannelId: 'orders', toChannelId: 'orders' }],
      e: ['end'],
    },
    ['s>l', 'l:body>a', 'a>l', 'l:done>v', 'v>e'],
  );

describe('inloop', () => {
  it('runs, stores and explains a scenario', async () => {
    const { call } = await setup();
    await w.save('scenarios', { id: 'sc', name: 'Orders', graph: loopOf(20, 4, call) });
    const r = await w.execute('sc', 'sim');
    expect(r).toMatchObject({
      status: 'passed',
      run: { status: 'passed', mode: 'simulation', summary: { steps: { failed: 0 }, assertions: { failed: 0 } } },
    });
    expect(r.run.summary!.latency.count).toBe(20);
    expect((await w.invoke('run.steps', { runId: r.runId, nodeId: 'a' })).total).toBe(20);
    const traces = await w.invoke('trace.query', { runId: r.runId, limit: 1000 });
    // Request and response, seen from both ends.
    expect(traces.total).toBe(80);
    const flows = await w.invoke('trace.flows', { runId: r.runId });
    expect(flows).toHaveLength(20);
    const one = await w.invoke('trace.query', { runId: r.runId, correlationId: flows[0]!.correlationId });
    expect(one.items.map((t) => `${t.side}:${t.direction}:${t.phase}`).sort()).toEqual([
      'peer:in:response',
      'peer:out:message',
      'system:in:message',
      'system:out:response',
    ]);
    expect((await w.invoke('trace.query', { runId: r.runId, text: 'WO-7"' })).total).toBeGreaterThan(0);
    expect(r.snapshot.subject.name).toBe('Orders');
    await w.invoke('entity.remove', { kind: 'scenarios', id: 'sc' });
    expect((await w.invoke('run.list', {} as never)).total).toBe(1);
    await w.invoke('run.remove', { runId: r.runId });
    expect((await w.invoke('trace.query', { runId: r.runId })).total).toBe(0);
  });

  it('refuses to start a broken scenario', async () => {
    const { call } = await setup();
    await w.save('scenarios', {
      id: 'bad',
      name: 'Bad',
      graph: chain({ a: ['action', { ...call, channelId: 'none' }] }),
    });
    await expect(w.invoke('run.start', { scenarioId: 'bad', environmentId: 'sim' })).rejects.toMatchObject({
      code: 'invalidScenario',
    });
  });

  it('runs scenarios side by side, but one after the other on the same channel', async () => {
    const { call } = await setup();
    const slow = (extra: Parameters<typeof chain>[0]) => chain({ d: ['delay', { ms: 600 }], ...extra });
    await w.save('scenarios', { id: 'a', name: 'A', graph: slow({ x: ['action', call] }) });
    await w.save('scenarios', { id: 'b', name: 'B', graph: slow({ x: ['action', call] }) });
    await w.save('scenarios', { id: 'c', name: 'C', graph: slow({}) });
    const start = async (scenarioId: string) =>
      (await w.invoke('run.start', { scenarioId, environmentId: 'sim' })).runId;
    const [a, b, c] = [await start('a'), await start('b'), await start('c')];
    await Promise.all([w.finished(a), w.finished(c)]);
    expect((await w.invoke('run.get', { runId: b })).run.status).toBe('running');
    const next = await start('a');
    expect((await w.invoke('run.get', { runId: next })).run.status).toBe('queued');
    await w.invoke('run.cancel', { runId: next });
    expect((await w.finished(next)).status).toBe('cancelled');
    expect((await w.finished(b)).status).toBe('passed');
    expect((await w.invoke('trace.query', { runId: b })).total).toBe(4);
  });

  it('shares a manually started simulator with a run and keeps it afterwards', async () => {
    const { call } = await setup();
    await w.save('scenarios', {
      id: 'sc',
      name: 'Orders',
      graph: chain({ f: ['fault', { channelId: 'orders', spec: { kind: 'delay', ms: 5 } }], a: ['action', call] }),
    });
    await w.invoke('simulator.start', { channelId: 'orders', environmentId: 'sim' });
    expect((await w.execute('sc', 'sim')).status).toBe('passed');
    expect(await w.invoke('simulator.list', null)).toMatchObject([
      { channelId: 'orders', state: 'open', inUse: false },
    ]);
    await w.invoke('simulator.stop', { channelId: 'orders' });
    expect(await w.invoke('simulator.list', null)).toEqual([]);
  });

  it('uses the same scenario against a real server', async () => {
    const { call, port } = await setup();
    await w.save('scenarios', { id: 'sc', name: 'Orders', graph: chain({ a: ['action', call] }) });
    // Another control plane plays the real MES, in its own Workers and with its own database.
    const other = await startControlPlane();
    try {
      await other.save('systems', { id: 'mes', name: 'MES', role: 'MES' });
      await other.save('channels', (await w.invoke('entity.list', { kind: 'channels' }))[0] as never);
      await other.invoke('simulator.start', { channelId: 'orders', environmentId: null });
      await w.save('environments', {
        id: 'real',
        name: 'Real',
        mode: 'real',
        variables: { MES: `http://127.0.0.1:${port}` },
      });
      const r = await w.execute('sc', 'real');
      expect(r.error).toBe('');
      const traces = await w.invoke('trace.query', { runId: r.runId });
      expect(new Set(traces.items.map((t) => t.side))).toEqual(new Set(['peer']));
      expect((await other.invoke('trace.live', null)).length).toBeGreaterThan(0);
    } finally {
      await other.stop();
    }
  });

  it('mixes a simulated MES with a real database', async () => {
    const { call } = await setup();
    const table = `hyb_${Date.now().toString(36)}`;
    w.secrets.set('pw', 'wb_test_Pw1');
    await w.save('channels', {
      id: 'pg',
      systemId: 'db',
      name: 'PG',
      protocol: 'postgresql',
      realConfig: { host: HOST, database: 'inloop', user: 'postgres', password: { $secret: 'pw' } },
    });
    await w.save('environments', {
      id: 'hy',
      name: 'Hybrid',
      mode: 'hybrid',
      bindings: { db: 'real', mes: 'virtual' },
    });
    const sql = (operation: string, address: string, extra = {}) =>
      ['action', { channelId: 'pg', operation, address, ...extra }] as ['action', Record<string, unknown>];
    await w.save('scenarios', {
      id: 'sc',
      name: 'Hybrid',
      graph: chain({
        ddl: sql('execute', `CREATE TABLE ${table} (no text, state text)`),
        order: ['action', { ...call, payload: '{"no":"WO-9"}', saveAs: 'order' }],
        save: sql('execute', `INSERT INTO ${table} VALUES ($1, $2)`, {
          payload: '["{{order.payload.no}}", "{{order.payload.state}}"]',
        }),
        check: sql('query', `SELECT state FROM ${table} WHERE no = $1`, {
          payload: '["WO-9"]',
          poll: { intervalMs: 50, timeoutMs: 3000 },
          assertions: [eq('payload.rowCount', '1'), eq('payload.rows.0.state', 'ACCEPTED')],
        }),
        drop: sql('execute', `DROP TABLE ${table}`),
      }),
    });
    const r = await w.execute('sc', 'hy');
    expect(r.error).toBe('');
    expect(r.run.mode).toBe('hybrid');
  });

  it('fails a run whose real server is missing, and says which one', async () => {
    const { call } = await setup();
    await w.save('scenarios', { id: 'sc', name: 'Orders', graph: chain({ a: ['action', call] }) });
    await w.save('environments', { id: 'real', name: 'Real', mode: 'real', variables: { MES: 'http://127.0.0.1:1' } });
    const r = await w.execute('sc', 'real');
    expect(r.status).toBe('failed');
    expect(r.run.summary!.firstError).toMatch(/ECONNREFUSED/);
  });

  it('keeps every message of a large run and stays responsive', async () => {
    const { call } = await setup();
    await w.save('scenarios', { id: 'big', name: 'Big', graph: loopOf(10_000, 50, call) });
    const { runId } = await w.invoke('run.start', { scenarioId: 'big', environmentId: 'sim' });
    const waits: number[] = [];
    let done = false;
    const end = w.finished(runId).then((r) => {
      done = true;
      return r;
    });
    while (!done) {
      const t0 = performance.now();
      await w.invoke('entity.list', { kind: 'systems' });
      waits.push(performance.now() - t0);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await end).error).toBe('');
    expect((await w.invoke('trace.query', { runId, limit: 1 })).total).toBe(40_000);
    expect(waits.sort((a, b) => a - b)[Math.floor(waits.length * 0.95)]!).toBeLessThan(500);
    const progress = w.events.filter((e) => e.name === 'run.progress').map((e) => e.data as Events['run.progress']);
    // Progress is throttled no matter how many messages there are.
    expect(progress.length).toBeLessThan(progress.at(-1)!.elapsedMs / 150 + 5);
  });

  describe('sample', () => {
    const problems = async (runId: string) =>
      (await w.invoke('run.steps', { runId, status: 'failed' })).items.map((s) => `${s.label}: ${s.message}`);
    it('runs without any server', async () => {
      w = await startControlPlane();
      const { scenarioIds } = await w.invoke('sample.install', null);
      expect(scenarioIds).toHaveLength(4);
      // An ERP that takes its time, as on a slow PC, has nothing on its way either when it is cut off.
      const erp = ((await w.invoke('entity.list', { kind: 'channels' })) as Channel[]).find(
        (c) => c.id === 'smp-erp-api',
      )!;
      const slow = JSON.parse(JSON.stringify(erp).replaceAll(/"delayMs":\d+/g, '"delayMs":300')) as Channel;
      for (const id of ['smp-sc-flow', 'smp-sc-fault', 'smp-sc-factory']) {
        if (id === 'smp-sc-factory') await w.save('channels', slow);
        const r = await w.execute(id, 'smp-env-sim');
        expect({ id, error: r.error, problems: await problems(r.runId) }).toEqual({ id, error: '', problems: [] });
      }
    });
    it('runs against a real Kafka and database', async () => {
      w = await startControlPlane();
      await w.invoke('sample.install', null);
      w.secrets.set('pw', 'wb_test_Pw1');
      const channels = (await w.invoke('entity.list', { kind: 'channels' })) as Channel[];
      const db = channels.find((c) => c.id === 'smp-db-pg')!;
      await w.save('channels', { ...db, realConfig: { ...db.realConfig, password: { $secret: 'pw' } } });
      const r = await w.execute('smp-sc-hybrid', 'smp-env-hybrid');
      expect({ error: r.error, problems: await problems(r.runId) }).toEqual({ error: '', problems: [] });
      // One correlation ID follows the order from ERP through MES and Robot.
      const flows = await w.invoke('trace.flows', { runId: r.runId });
      const kafka = await w.invoke('trace.query', {
        runId: r.runId,
        correlationId: flows[0]!.correlationId,
        text: 'orderNo',
      });
      expect(new Set(kafka.items.map((t) => t.systemId))).toEqual(new Set(['smp-mes', 'smp-robot']));
    });
  });

  it('keeps definitions after a restart and marks an interrupted run', async () => {
    await setup();
    await w.storage.createRun(
      {
        id: 'x',
        kind: 'scenario',
        origin: '',
        scenarioId: 's',
        scenarioName: 's',
        environmentId: 'e',
        environmentName: 'e',
        mode: 'real',
        status: 'running',
        startedAt: 1,
        finishedAt: null,
        summary: null,
      },
      {},
    );
    await w.stop();
    w = await startControlPlane(w.dir);
    expect(await w.invoke('entity.list', { kind: 'channels' })).toHaveLength(1);
    expect((await w.invoke('run.get', { runId: 'x' })).run.status).toBe('aborted');
  });

  it('removes what belongs to a removed system and refuses dangling references', async () => {
    await setup();
    await expect(w.save('channels', { id: 'c2', systemId: 'nope', name: 'x', protocol: 'rest' })).rejects.toMatchObject(
      { code: 'missingRef' },
    );
    await w.invoke('entity.remove', { kind: 'systems', id: 'mes' });
    expect(await w.invoke('entity.list', { kind: 'channels' })).toEqual([]);
  });
});
