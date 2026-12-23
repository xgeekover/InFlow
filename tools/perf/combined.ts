/**
 * Everything at the same time on this PC, with proof that nothing got lost.
 * `node tools/perf/combined.ts [seconds] [crash every n seconds]`
 * A minute shows how the engines get along; half an hour or more shows leaks. Needs tools/local-env.
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { type Line, LoadTest, Pipeline, Workflow } from '../../src/shared/model.ts';
import { chain, graph } from '../../tests/helpers/graph.ts';
import { fresh, postgres, topic } from '../../tests/helpers/servers.ts';
import { HOST, PW } from '../../tests/helpers/worker-pool.ts';
import { result, round, world } from './shared.ts';

const seconds = Number(process.argv[2] ?? 60);
const crashEvery = Number(process.argv[3] ?? 0);
const RATE = { kafka: 3000, rows: 500, workflows: 50 };
const LINES = 3;

const w = await world();
const db = await postgres();
const table = fresh('rows');
await db.query(`CREATE TABLE ${table} (seq int, sent_at double precision)`);
w.secrets.set('pw', PW);
await w.save('channels', {
  id: 'pg',
  systemId: 's',
  name: 'pg',
  protocol: 'postgresql',
  realConfig: { host: HOST, database: 'flowcraft', user: 'postgres', password: { $secret: 'pw' } } as never,
});
const topics = { in: await topic('all-in', 4), out: await topic('all-out', 4), rows: fresh('all/rows') };

// 1. Kafka → change → Kafka, on two Workers.
await w.save(
  'pipelines',
  Pipeline.parse({
    id: 'fast',
    name: 'Kafka to Kafka',
    environmentId: 'real',
    workers: 2,
    graph: graph(
      {
        in: ['source', { channelId: 'kafka', address: topics.in, from: 'earliest' }],
        change: ['transform', { template: '{"seq": {{payload.seq}}, "sentAt": {{payload.sentAt}}, "ok": true}' }],
        out: ['sink', { channelId: 'kafka', operation: 'produce', address: topics.out, batchSize: 500, lingerMs: 5 }],
      },
      ['in>change', 'change>out'],
    ),
  }),
);
// 2. MQTT → database, in batches.
await w.save(
  'pipelines',
  Pipeline.parse({
    id: 'rows',
    name: 'MQTT to PostgreSQL',
    environmentId: 'real',
    graph: graph(
      {
        in: ['source', { channelId: 'mqtt', address: topics.rows }],
        out: [
          'sink',
          {
            channelId: 'pg',
            operation: 'execute',
            address: `INSERT INTO ${table} VALUES ($1, $2)`,
            payload: '[{{payload.seq}}, {{payload.sentAt}}]',
            batchSize: 200,
            lingerMs: 20,
          },
        ],
      },
      ['in>out'],
    ),
  }),
);
const stages = [{ seconds, rate: RATE.kafka }];
const load = (id: string, extra: Record<string, unknown>) =>
  w.save('loadTests', LoadTest.parse({ id, name: id, target: 'channel', ...extra }));
await load('fast', {
  channelId: 'kafka',
  operation: 'produce',
  address: topics.in,
  startRate: RATE.kafka,
  stages,
  batchSize: 50,
  measure: { channelId: 'kafka', address: topics.out, waitMs: 30_000 },
});
await load('rows', {
  channelId: 'mqtt',
  operation: 'publish',
  address: topics.rows,
  startRate: RATE.rows,
  stages: [{ seconds, rate: RATE.rows }],
});
// 3. Short workflows.
await w.save(
  'workflows',
  Workflow.parse({
    id: 'short',
    name: 'short',
    graph: chain({
      a: ['set', { values: { n: '{{input.n}}' } }],
      b: ['assert', { assertions: [{ left: 'n', op: 'gte', right: '0' }] }],
      c: ['set', { values: { ok: 'yes' } }],
    }),
  }),
);
await load('flows', {
  target: 'workflow',
  workflowId: 'short',
  input: { n: '{{seq}}' },
  startRate: RATE.workflows,
  stages: [{ seconds, rate: RATE.workflows }],
});
// 4. The sample factory: a stream fed by virtual lines, and a scenario with faults over and over.
await w.installSample(3000);
const line = (await w.invoke('entity.list', { kind: 'lines' })).find((l) => l.id === 'smp-ln-door') as Line;
for (let i = 1; i <= LINES; i++)
  await w.save('lines', { ...line, id: `line${i}`, name: `Line ${i}`, items: 0, seed: i, itemId: `L${i}-{{$seq 6}}` });

const cell = (await w.invoke('entity.list', { kind: 'pipelines' })).find((p) => p.id === 'smp-pl-cell') as Pipeline;
await w.save('pipelines', { ...cell, environmentId: 'smp-env-sim' });

const start = Date.now();
await w.invoke('pipeline.start', { pipelineId: 'smp-pl-cell' });
for (const pipelineId of ['fast', 'rows']) await w.invoke('pipeline.start', { pipelineId });
await new Promise((r) => setTimeout(r, 2000));
for (let i = 1; i <= LINES; i++) await w.invoke('line.start', { lineId: `line${i}`, environmentId: 'smp-env-sim' });
const loads = await Promise.all(
  ['fast', 'rows', 'flows'].map((id) => w.invoke('load.start', { loadTestId: id, environmentId: 'real' })),
);

const memory: { at: number; rss: number; db: number }[] = [];
let delay = 0;
let worstDelay = 0;
let last = performance.now();
// How late a timer of the control plane comes says how busy it is.
const pulse = setInterval(() => {
  const now = performance.now();
  delay = Math.max(delay, now - last - 100);
  last = now;
}, 100);
const watch = setInterval(async () => {
  memory.push({
    at: Math.round((Date.now() - start) / 1000),
    rss: process.memoryUsage().rss / 1e6,
    db: statSync(join(w.dir, 'flowcraft.db')).size / 1e6,
  });
  worstDelay = Math.max(worstDelay, delay);
  delay = 0;
  if (memory.length % 12 === 0) {
    const s = await w.invoke('monitor.now', null);
    const m = memory.at(-1)!;
    console.log(
      `${m.at} s: ${Math.round(m.rss)} MB, db ${Math.round(m.db)} MB, ` +
        s.streams.map((x) => `${x.pipelineId} ${x.state} ${Math.round(x.perSecond)}/s lag ${x.lag}`).join(', '),
    );
  }
  w.events.length = Math.min(w.events.length, 0);
}, 5000);
let crashes = 0;
const crash =
  crashEvery > 0
    ? setInterval(() => {
        void w.data.crash(crashes++ % 2 === 0 ? 'pipeline:fast' : 'pipeline:rows').catch(() => {});
      }, crashEvery * 1000)
    : null;

const status = async (runId: string) => (await w.invoke('run.get', { runId })).run;
const over = async (runId: string) => {
  for (;;) {
    const run = await status(runId);
    if (run.finishedAt) return run;
    await new Promise((r) => setTimeout(r, 200));
  }
};
let scenarios = 0;
let failed = 0;
const scenarioLoop = (async () => {
  while (Date.now() - start < seconds * 1000) {
    const { runId } = await w.invoke('run.start', { scenarioId: 'smp-sc-fault', environmentId: 'smp-env-sim' });
    scenarios++;
    const run = await over(runId);
    if (run.status !== 'passed') {
      failed++;
      console.log('scenario', run.status, run.summary?.firstError);
    }
  }
})();
const [fast, rows, flows] = await Promise.all(loads.map((l) => over(l.runId)));
if (crash) clearInterval(crash);
await scenarioLoop;
const lines = (await w.invoke('monitor.now', null)).lines;
for (let i = 1; i <= LINES; i++) await w.invoke('line.stop', { lineId: `line${i}` });
const streams = (await w.invoke('monitor.now', null)).streams;
for (const s of streams) await w.invoke('pipeline.stop', { pipelineId: s.pipelineId, mode: 'drain' });
clearInterval(watch);
clearInterval(pulse);
const { rows: counted } = await db.query(`SELECT COUNT(DISTINCT seq)::int AS n, COUNT(*)::int AS all FROM ${table}`);
await db.query(`DROP TABLE ${table}`);
await db.end();

const m = (run: typeof fast) => run!.summary!.metrics!;
const part = Math.max(1, Math.floor(memory.length / 5));
const mean = (xs: { rss: number }[]) => xs.reduce((n, x) => n + x.rss, 0) / Math.max(1, xs.length);
// The first fifth is warming up, so growth is measured from the second one on.
const early = mean(memory.slice(part, part * 2));
const late = mean(memory.slice(-part));
result('combined', {
  seconds,
  crashes,
  kafka: {
    sent: m(fast).ok,
    lost: m(fast).lost,
    duplicates: m(fast).duplicates,
    p95: m(fast).e2eP95,
    p99: m(fast).e2eP99,
  },
  database: {
    sent: m(rows).ok,
    stored: counted[0].n,
    lost: m(rows).ok! - counted[0].n,
    duplicates: counted[0].all - counted[0].n,
  },
  workflows: { started: m(flows).sent, passed: m(flows).ok, failed: m(flows).failed, p95: m(flows).p95 },
  lines: lines.map((l) => ({ stations: l.stations.length, finished: l.finished, signals: l.sent, failed: l.failed })),
  scenarios: { runs: scenarios, failed },
  streams: streams.map((s) => ({
    id: s.pipelineId,
    dead: s.counters.dead,
    dropped: s.counters.dropped,
    restarts: s.restarts,
  })),
  controlDelayMs: round(worstDelay),
  rssMb: { early: round(early), late: round(late), growthPercent: round((late / early - 1) * 100) },
  dbMb: round(memory.at(-1)?.db ?? 0),
});
await w.stop();
process.exit(0);
