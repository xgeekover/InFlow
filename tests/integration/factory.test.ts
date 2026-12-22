import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Channel, Line, LoadTest, Pipeline } from '../../src/shared/model.ts';
import { behavior, rule } from '../helpers/bench.ts';
import { startControlPlane } from '../helpers/control-plane.ts';
import { chain, graph } from '../helpers/graph.ts';
import { BROKERS, fresh, postgres, topic } from '../helpers/servers.ts';
import { freePort, HOST, PW } from '../helpers/worker-pool.ts';
import { unzip } from '../helpers/zip.ts';

let w: Awaited<ReturnType<typeof startControlPlane>>;
afterEach(async () => {
  await w?.stop();
});
const eq = (left: string, right: string) => ({ left, op: 'eq', right });
const problems = async (runId: string) =>
  (await w.invoke('run.steps', { runId, status: 'failed' })).items.map((s) => `${s.label}: ${s.message}`);
/** Kafka and the database are real, everything else is simulated. */
async function factory() {
  w = await startControlPlane();
  w.secrets.set('pw', PW);
  const plc = freePort();
  const mes = freePort();
  const channels: Record<string, Partial<Channel>> = {
    kafka: { protocol: 'kafka', realConfig: { brokers: BROKERS[0]! } },
    db: {
      protocol: 'postgresql',
      realConfig: { host: HOST, database: 'flowcraft', user: 'postgres', password: { $secret: 'pw' } },
    },
    plc: { protocol: 'tcp', virtualConfig: { port: plc } },
    mes: {
      protocol: 'rest',
      virtualConfig: { port: mes },
      ...(behavior(rule('**', [{ type: 'reply', status: '200', payload: '{"ok": true}' }])) as object),
    },
  };
  for (const [id, c] of Object.entries(channels)) {
    await w.save('systems', { id, name: id, role: 'X' });
    await w.save('channels', { id, systemId: id, name: id, ...c } as Partial<Channel>);
  }
  await w.save('environments', { id: 'sim', name: 'Sim', mode: 'simulation' });
  await w.save('environments', {
    id: 'mix',
    name: 'Mix',
    mode: 'hybrid',
    bindings: { kafka: 'real', db: 'real', plc: 'virtual', mes: 'virtual' },
  } as never);
}

describe('virtual lines and load', () => {
  it('runs dozens of machines at once, and every report arrives at the simulated MES', async () => {
    await factory();
    const report = (on: string) => ({
      on,
      channelId: 'mes',
      actor: 'peer',
      operation: 'request',
      address: `/stations/{{station.name}}/${on}`,
    });
    await w.save(
      'lines',
      Line.parse({
        id: 'l',
        name: 'Line 1',
        items: 40,
        speed: 20,
        stations: [
          { id: 'in', name: 'Feeder', kind: 'source', cycleMs: 200 },
          ...Array.from({ length: 48 }, (_, i) => ({
            id: `s${i}`,
            name: `M${i}`,
            kind: (['conveyor', 'machine', 'robot', 'buffer'] as const)[i % 4]!,
            cycleMs: 300,
            capacity: i % 4 === 1 ? 1 : 3,
            events: i % 12 === 0 ? [report('done')] : [],
          })),
          { id: 'out', name: 'Out', kind: 'sink', cycleMs: 1, events: [report('enter')] },
        ],
      }),
    );
    const { runId } = await w.invoke('line.start', { lineId: 'l', environmentId: 'sim' });
    const r = await w.finished(runId);
    expect(r).toMatchObject({ kind: 'line', status: 'passed', error: '' });
    const { run } = await w.invoke('run.get', { runId });
    expect(run.summary!.metrics).toMatchObject({ created: 40, finished: 40, inside: 0, failed: 0, messages: 200 });
    // Sent by the station, received by the simulated MES, and the answer to both.
    const seen = await w.invoke('trace.query', { runId, limit: 1000 });
    expect(seen.items.filter((t) => t.side === 'system' && t.direction === 'in' && t.phase === 'message')).toHaveLength(
      200,
    );
    expect(new Set(seen.items.map((t) => t.correlationId)).size).toBe(40);
  });

  it('tests a whole factory: a virtual line, real Kafka and database, a stream that crashes', async () => {
    await factory();
    const events = await topic('events', 2);
    const db = await postgres();
    const table = fresh('production');
    await db.query(`CREATE TABLE ${table} (item text primary key, station text)`);
    // The stream books each finished item, and lets the robot start on each item that has arrived.
    await w.save(
      'pipelines',
      Pipeline.parse({
        id: 'p',
        name: 'MES bridge',
        environmentId: null,
        commitMs: 100,
        traceSample: 1,
        graph: graph(
          {
            s: ['source', { channelId: 'kafka', address: events, from: 'earliest', groupId: fresh('g') }],
            r: ['route', { when: { all: true, items: [eq('payload.event', 'enter')] } }],
            go: [
              'sink',
              { channelId: 'plc', operation: 'send', payload: '{"itemId": "{{payload.itemId}}", "command": "START"}' },
            ],
            book: [
              'sink',
              {
                channelId: 'db',
                operation: 'execute',
                address: `INSERT INTO ${table} VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                payload: '["{{payload.itemId}}", "{{payload.station}}"]',
              },
            ],
          },
          ['s>r', 'r:true>go', 'r:false>book'],
        ),
      }),
    );
    const tell = (on: string) => ({ on, channelId: 'kafka', actor: 'peer', operation: 'produce', address: events });
    await w.save(
      'lines',
      Line.parse({
        id: 'l',
        name: 'Cell',
        items: 60,
        speed: 10,
        stations: [
          { id: 'in', name: 'Feeder', kind: 'source', cycleMs: 500 },
          { id: 'c', name: 'Conveyor', kind: 'conveyor', cycleMs: 1000, capacity: 10 },
          {
            id: 'r',
            name: 'Robot',
            kind: 'robot',
            cycleMs: 400,
            permit: { channelId: 'plc', side: 'system', itemKey: 'itemId', timeoutMs: 300_000 },
            events: [tell('enter')],
          },
          {
            id: 'out',
            name: 'Out',
            kind: 'sink',
            cycleMs: 1,
            events: [
              {
                ...tell('enter'),
                payload: '{"event": "finished", "itemId": "{{item.id}}", "station": "{{station.name}}"}',
              },
            ],
          },
        ],
      }),
    );
    await w.save('scenarios', {
      id: 'sc',
      name: 'Factory',
      graph: chain({
        up: ['pipeline', { pipelineId: 'p', action: 'start' }],
        line: ['line', { lineId: 'l', action: 'start' }],
        some: ['delay', { ms: 1500 }],
        crash: ['pipeline', { pipelineId: 'p', action: 'crash' }],
        end_: [
          'line',
          {
            lineId: 'l',
            action: 'wait',
            timeoutMs: 60_000,
            assertions: [eq('last.payload.finished', '60')],
            saveAs: 'made',
          },
        ],
        flow: ['pipeline', { pipelineId: 'p', action: 'drain', assertions: [eq('last.payload.dead', '0')] }],
        rows: [
          'action',
          {
            channelId: 'db',
            operation: 'query',
            address: `SELECT count(*)::int AS n FROM ${table}`,
            assertions: [eq('payload.rows.0.n', '60')],
          },
        ],
      }),
    });
    const r = await w.execute('sc', 'mix');
    expect({ error: r.error, problems: await problems(r.runId) }).toEqual({ error: '', problems: [] });
    // What the test started is over with the test, and has a record of its own.
    expect(await w.invoke('monitor.now', null)).toMatchObject({ streams: [], lines: [] });
    const kinds = (await w.invoke('run.list', {})).items.map((x) => [x.kind, x.status]);
    expect(kinds.sort()).toEqual([
      ['line', 'passed'],
      ['pipeline', 'passed'],
      ['scenario', 'passed'],
    ]);
    for (const format of ['html', 'xlsx'] as const) {
      const path = join(w.dir, `report.${format}`);
      await w.plane.exportReport(r.runId, format, 'ko', path);
      const content = readFileSync(path);
      const text = format === 'html' ? content.toString() : [...unzip(content).values()].join('');
      for (const word of ['MES bridge', '가상 라인', '전달', '완성', '초당 처리', '시간에 따른 변화'])
        expect(text).toContain(word);
      expect(text).not.toMatch(/<script/);
    }
    await db.query(`DROP TABLE ${table}`);
    await db.end();
  });

  it('measures the whole way of a load through a stream, also while the stream fails', async () => {
    await factory();
    const [input, output] = [await topic('in', 3), await topic('out', 3)];
    await w.save(
      'pipelines',
      Pipeline.parse({
        id: 'p',
        name: 'p',
        environmentId: 'mix',
        commitMs: 100,
        graph: graph(
          {
            s: ['source', { channelId: 'kafka', address: input, from: 'earliest', groupId: fresh('g') }],
            k: ['sink', { channelId: 'kafka', operation: 'produce', address: output }],
          },
          ['s>k'],
        ),
      }),
    );
    const load = (id: string, extra: object) =>
      w.save(
        'loadTests',
        LoadTest.parse({
          id,
          name: id,
          channelId: 'kafka',
          operation: 'produce',
          address: input,
          startRate: 2000,
          stages: [{ seconds: 3, rate: 2000 }],
          batchSize: 50,
          measure: { channelId: 'kafka', address: output },
          ...extra,
        }),
      );
    await load('l', { limits: { minRate: 1800, maxP95Ms: 500 } });
    await w.invoke('pipeline.start', { pipelineId: 'p' });
    const { runId } = await w.invoke('load.start', { loadTestId: 'l', environmentId: 'mix' });
    expect(await w.finished(runId)).toMatchObject({ status: 'passed', error: '' });
    const m = (await w.invoke('run.get', { runId })).run.summary!.metrics!;
    expect(m).toMatchObject({ failed: 0, lost: 0, duplicates: 0 });
    expect(m.received).toBe(m.ok);
    expect(m.e2eP99!).toBeGreaterThan(0);
    await w.invoke('pipeline.stop', { pipelineId: 'p' });

    await load('l2', { limits: { maxDuplicates: 100_000 } });
    await w.save('scenarios', {
      id: 'sc',
      name: 'Crash under load',
      graph: graph(
        {
          start: ['start'],
          up: ['pipeline', { pipelineId: 'p', action: 'start' }],
          f: ['fork'],
          l: ['load', { loadTestId: 'l2', assertions: [eq('last.payload.lost', '0')] }],
          d: ['delay', { ms: 1200 }],
          c: ['pipeline', { pipelineId: 'p', action: 'crash' }],
          j: ['join'],
          end: ['end'],
        },
        ['start>up', 'up>f', 'f>l', 'f>d', 'd>c', 'c>j', 'l>j', 'j>end'],
      ),
    });
    const r = await w.execute('sc', 'mix');
    expect({ error: r.error, problems: await problems(r.runId) }).toEqual({ error: '', problems: [] });
  });

  it('says what a load test missed', async () => {
    await factory();
    await w.save('channels', {
      id: 'mes',
      systemId: 'mes',
      name: 'mes',
      protocol: 'rest',
      virtualConfig: { port: freePort() },
      ...behavior(rule('**', [{ type: 'reply', status: '503' }])),
    } as never);
    await w.save(
      'loadTests',
      LoadTest.parse({
        id: 'l',
        name: 'l',
        channelId: 'mes',
        operation: 'request',
        params: { method: 'POST' },
        address: '/x',
        startRate: 100,
        stages: [{ seconds: 1, rate: 100 }],
        limits: { minRate: 90 },
      }),
    );
    const { runId } = await w.invoke('load.start', { loadTestId: 'l', environmentId: 'sim' });
    const r = await w.finished(runId);
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/503|error/i);
  });

  it('runs a workflow many times', async () => {
    await factory();
    await w.save('workflows', {
      id: 'wf',
      name: 'wf',
      maxConcurrent: 50,
      graph: chain({ s: ['set', { values: { n: '{{input.n}}' } }] }),
    } as never);
    await w.save(
      'loadTests',
      LoadTest.parse({
        id: 'l',
        name: 'l',
        target: 'workflow',
        workflowId: 'wf',
        input: { n: '{{seq}}' },
        startRate: 100,
        stages: [{ seconds: 2, rate: 100 }],
      }),
    );
    const { runId } = await w.invoke('load.start', { loadTestId: 'l', environmentId: null });
    expect(await w.finished(runId)).toMatchObject({ status: 'passed', error: '' });
    const { total } = await w.invoke('run.list', { kind: 'workflow' });
    expect(total).toBeGreaterThan(180);
  });
});
