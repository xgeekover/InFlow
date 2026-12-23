import { appendFileSync } from 'node:fs';
import type { MonitorSnapshot } from '../../src/shared/ipc.ts';
import { startControlPlane } from '../../tests/helpers/control-plane.ts';
import { HOST } from '../../tests/helpers/worker-pool.ts';

export type World = Awaited<ReturnType<typeof startControlPlane>>;

/** The engine with an environment in which everything is real. */
export async function world() {
  const w = await startControlPlane();
  await w.save('environments', { id: 'real', name: 'Real', mode: 'real' });
  await w.save('systems', { id: 's', name: 'Servers', role: 'X' });
  const channel = (id: string, protocol: string, realConfig: Record<string, unknown>) =>
    w.save('channels', { id, systemId: 's', name: id, protocol, realConfig: realConfig as never });
  await channel('kafka', 'kafka', { brokers: `${HOST}:9092` });
  await channel('mqtt', 'mqtt', { url: `mqtt://${HOST}:1883` });
  return w;
}

/** The highest values the app itself has shown, and how much the process grew. */
export function peaks(w: World) {
  let queue = 0;
  let waiting = 0;
  const from = process.memoryUsage().rss;
  let rss = from;
  const cpu = process.cpuUsage();
  const t0 = performance.now();
  const timer = setInterval(async () => {
    rss = Math.max(rss, process.memoryUsage().rss);
    const now: MonitorSnapshot = await w.invoke('monitor.now', null);
    for (const s of now.streams) for (const q of Object.values(s.queues)) queue = Math.max(queue, q.peak);
    waiting = Math.max(waiting, now.workflows.waiting);
  }, 500);
  return () => {
    clearInterval(timer);
    const used = process.cpuUsage(cpu);
    return {
      queuePeak: queue,
      workflowsWaiting: waiting,
      rssPeakMb: Math.round(rss / 1e6),
      cpuCores: round((used.user + used.system) / 1000 / (performance.now() - t0)),
    };
  };
}
export const round = (n: number) => Math.round(n * 100) / 100;

/** One line for the screen, and one for the record when `PERF_LOG` names a file. */
export function result(what: string, values: Record<string, unknown>) {
  const line = JSON.stringify({
    what,
    ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === 'number' ? round(v) : v])),
  });
  console.log(line);
  if (process.env.PERF_LOG) appendFileSync(process.env.PERF_LOG, `${line}\n`);
}
