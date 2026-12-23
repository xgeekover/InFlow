/** How many short workflows finish per second, alone on this PC. `node tools/perf/workflow.ts [runs]` */

import type { Events } from '../../src/shared/ipc.ts';
import { Workflow } from '../../src/shared/model.ts';
import { startControlPlane } from '../../tests/helpers/control-plane.ts';
import { chain } from '../../tests/helpers/graph.ts';

const total = Number(process.argv[2] ?? 2000);
const w = await startControlPlane();
await w.save(
  'workflows',
  Workflow.parse({
    id: 'w',
    name: 'w',
    maxConcurrent: 100,
    maxQueued: 100_000,
    graph: chain({
      a: ['set', { values: { qty: '{{input.qty}}' } }],
      b: ['assert', { assertions: [{ left: 'qty', op: 'gt', right: '0' }] }],
      c: ['file', { operation: 'append', format: 'csv', path: 'out.csv', content: '{"qty": {{qty}}}' }],
    }),
  }),
);
const t0 = performance.now();
const starts = await Promise.all(
  Array.from({ length: total }, (_, i) => w.invoke('workflow.start', { workflowId: 'w', input: { qty: i + 1 } })),
);
const t1 = performance.now();
// Counted, because looking for each run in the list of events would take longer than the runs.
const results = () => w.events.filter((e) => e.name === 'run.finished').map((e) => e.data as Events['run.finished']);
while (w.events.length < total || results().length < starts.length) await new Promise((r) => setTimeout(r, 50));
const t2 = performance.now();
console.log(
  JSON.stringify({
    total,
    passed: results().filter((r) => r.status === 'passed').length,
    acceptedPerSecond: Math.round((total / (t1 - t0)) * 1000),
    finishedPerSecond: Math.round((total / (t2 - t0)) * 1000),
    rssMb: Math.round(process.memoryUsage().rss / 1e6),
  }),
);
await w.stop();
