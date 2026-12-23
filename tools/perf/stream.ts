/**
 * The stream engine, alone on this PC. `node tools/perf/stream.ts [kafka|push|catchup] [rate] [seconds]`
 * Needs the servers of tools/local-env. Load and measurement come from the app's own load test, which
 * counts at the far end what arrived, what is missing and what came twice.
 */
import { LoadTest, Pipeline } from '../../src/shared/model.ts';
import { graph } from '../../tests/helpers/graph.ts';
import { topic } from '../../tests/helpers/servers.ts';
import { peaks, result, world } from './shared.ts';

const [what = 'kafka', rate = '10000', seconds = '15'] = process.argv.slice(2);
const w = await world();
const topics = { in: await topic('perf-in', 4), out: await topic('perf-out', 4) };

/** Reads, changes and sends every event on. */
const pipeline = (source: Record<string, unknown>) =>
  Pipeline.parse({
    id: 'p',
    name: 'p',
    environmentId: 'real',
    traceSample: 0.001,
    queueSize: 5000,
    graph: graph(
      {
        in: ['source', source],
        change: ['transform', { template: '{"seq": {{payload.seq}}, "sentAt": {{payload.sentAt}}, "ok": true}' }],
        out: ['sink', { channelId: 'kafka', operation: 'produce', address: topics.out, batchSize: 500, lingerMs: 5 }],
      },
      ['in>change', 'change>out'],
    ),
  });
const load = (channelId: string, operation: string, address: string, extra: Record<string, unknown> = {}) =>
  LoadTest.parse({
    id: 'l',
    name: 'l',
    target: 'channel',
    channelId,
    operation,
    address,
    payload: '{"seq": {{seq}}, "sentAt": {{sentAt}}, "line": "A", "qty": 3}',
    batchSize: 100,
    maxInFlight: 5000,
    stages: [
      // The rate climbs in a straight line through a stage, so the last one starts at the full rate.
      { seconds: 4, rate: Number(rate) },
      { seconds: Number(seconds), rate: Number(rate) },
    ],
    measure: { channelId: 'kafka', address: topics.out, waitMs: 20_000 },
    ...extra,
  });

const watch = peaks(w);
if (what === 'catchup') {
  // First everything into the topic, then the stream as fast as it can.
  await w.save('loadTests', load('kafka', 'produce', topics.in, { measure: null }));
  const { runId } = await w.invoke('load.start', { loadTestId: 'l', environmentId: 'real' });
  await w.finished(runId);
  const { run } = await w.invoke('run.get', { runId });
  const total = run.summary!.metrics!.ok!;
  await w.save('pipelines', pipeline({ channelId: 'kafka', address: topics.in, from: 'earliest' }));
  await w.invoke('pipeline.start', { pipelineId: 'p' });
  const t0 = performance.now();
  for (;;) {
    const [s] = (await w.invoke('monitor.now', null)).streams;
    if (s && s.counters.delivered >= total) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const s = (performance.now() - t0) / 1000;
  result(`stream ${what}`, { events: total, seconds: s, eventsPerSecond: total / s, ...watch() });
} else {
  const push = what === 'push';
  await w.save(
    'pipelines',
    pipeline(
      push ? { channelId: 'mqtt', address: topics.in } : { channelId: 'kafka', address: topics.in, from: 'latest' },
    ),
  );
  await w.invoke('pipeline.start', { pipelineId: 'p' });
  await new Promise((r) => setTimeout(r, 2000));
  await w.save('loadTests', push ? load('mqtt', 'publish', topics.in) : load('kafka', 'produce', topics.in));
  const { runId } = await w.invoke('load.start', { loadTestId: 'l', environmentId: 'real' });
  await w.finished(runId);
  const { run } = await w.invoke('run.get', { runId });
  result(`stream ${what} at ${rate}/s`, { status: run.status, ...run.summary!.metrics, ...watch() });
}
await w.invoke('pipeline.stop', { pipelineId: 'p', mode: 'stop' });
await w.stop();
