import { afterEach, describe, expect, it } from 'vitest';
import type { ErrorOverview } from '../../src/shared/ipc.ts';
import { type Channel, Line, LoadTest, Pipeline } from '../../src/shared/model.ts';
import { behavior, rule } from '../helpers/bench.ts';
import { startControlPlane } from '../helpers/control-plane.ts';
import { chain, graph } from '../helpers/graph.ts';
import { freePort } from '../helpers/worker-pool.ts';

let w: Awaited<ReturnType<typeof startControlPlane>>;
afterEach(async () => {
  await w?.stop();
});
/** Four simulated systems, one of which refuses everything. */
async function setup() {
  w = await startControlPlane();
  const answers: Record<string, object> = {
    good: { status: '200' },
    bad: { status: '503', payload: '{"why": "maintenance"}' },
    slow: { status: '503' },
    mes: { status: '500' },
  };
  for (const [id, reply] of Object.entries(answers)) {
    await w.save('systems', { id, name: id, role: 'X' });
    await w.save('channels', {
      id,
      systemId: id,
      name: id,
      protocol: 'rest',
      virtualConfig: { port: freePort() },
      ...behavior(rule('**', [{ type: 'reply', ...reply }])),
    } as Partial<Channel>);
  }
  await w.save('environments', { id: 'sim', name: 'Sim', mode: 'simulation' });
}
const post = (channelId: string) => ({ channelId, operation: 'request', params: { method: 'POST' }, address: '/x' });
const ok = [{ left: 'status', op: 'eq', right: '200' }];
const overview = () => w.invoke('monitor.errors', { minutes: 10 });
const of = (o: ErrorOverview, id: string) => o.subjects.find((s) => s.id === id);
async function until(good: (o: ErrorOverview) => boolean, ms = 20_000): Promise<ErrorOverview> {
  for (const end = Date.now() + ms; ; ) {
    const o = await overview();
    if (good(o)) return o;
    if (Date.now() > end) throw new Error(`Still ${JSON.stringify(o.subjects).slice(0, 1500)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('the overview of errors', () => {
  it('shows scenarios, a workflow, a load test, a line and a stream that fail at the same time', async () => {
    await setup();
    // Goes on after each failure, so its errors show while it is still running.
    const failing = (channelId: string, pause: number) =>
      graph(
        {
          start: ['start'],
          loop: ['loop', { count: 5 }],
          send: ['action', { ...post(channelId), assertions: ok }, { continueOnFail: true, label: 'Send order' }],
          rest: ['delay', { ms: pause }],
          end: ['end'],
        },
        ['start>loop', 'loop:body>send', 'send>rest', 'rest>loop', 'loop:done>end'],
      );
    await w.save('scenarios', { id: 'bad', name: 'Refused', graph: failing('bad', 400) });
    await w.save('scenarios', { id: 'good', name: 'Fine', graph: failing('good', 400) });
    await w.save('workflows', {
      id: 'wf',
      name: 'Handles it',
      graph: graph(
        {
          start: ['start'],
          ask: ['workflow', { workflowId: 'broken' }],
          instead: ['set', { values: { n: '1' } }],
          end: ['end'],
        },
        ['start>ask', 'ask>end', 'ask:error>instead', 'instead>end'],
      ),
    } as never);
    await w.save('workflows', {
      id: 'broken',
      name: 'Broken',
      graph: chain({ check: ['assert', { assertions: [{ left: 'input.n', op: 'eq', right: '1' }] }] }),
    } as never);
    await w.save(
      'loadTests',
      LoadTest.parse({
        id: 'load',
        name: 'Too much',
        ...post('slow'),
        startRate: 200,
        stages: [{ seconds: 2, rate: 200 }],
      }),
    );
    await w.save(
      'lines',
      Line.parse({
        id: 'line',
        name: 'Line 1',
        items: 5,
        stations: [
          { id: 'in', name: 'In', kind: 'source', cycleMs: 100 },
          {
            id: 's1',
            name: 'Press',
            kind: 'machine',
            cycleMs: 50,
            events: [{ on: 'done', channelId: 'mes', actor: 'peer', address: '/done' }],
          },
          { id: 'out', name: 'Out', kind: 'sink' },
        ],
      }),
    );
    // Nobody listens there: a real server that is down.
    await w.save('systems', { id: 'far', name: 'far', role: 'X' });
    await w.save('channels', {
      id: 'far',
      systemId: 'far',
      name: 'far',
      protocol: 'mqtt',
      realConfig: { url: `mqtt://127.0.0.1:${freePort()}` },
    } as Partial<Channel>);
    await w.save('environments', { id: 'real', name: 'Real', mode: 'real' });
    await w.save(
      'pipelines',
      Pipeline.parse({
        id: 'stream',
        name: 'Cut off',
        environmentId: 'real',
        graph: graph(
          {
            in: ['source', { channelId: 'far', address: 'a' }],
            out: ['sink', { channelId: 'far', operation: 'publish', address: 'b' }],
          },
          ['in>out'],
        ),
      }),
    );

    // Takes a moment to give up on the missing server.
    await w.invoke('pipeline.start', { pipelineId: 'stream' }).catch(() => {});
    const [bad, good] = await Promise.all(
      ['bad', 'good'].map((scenarioId) => w.invoke('run.start', { scenarioId, environmentId: 'sim' })),
    );
    await w.invoke('workflow.start', { workflowId: 'wf' });
    const { runId: load } = await w.invoke('load.start', { loadTestId: 'load', environmentId: 'sim' });
    const { runId: line } = await w.invoke('line.start', { lineId: 'line', environmentId: 'sim' });

    // While they run: what fails can be told from what is fine.
    const live = await until((o) => (of(o, 'bad')?.errors ?? 0) >= 2 && of(o, 'bad')!.running === 1);
    expect(of(live, 'good')).toMatchObject({ name: 'Fine', running: 1, errors: 0 });
    expect(live.groups.find((g) => g.id === 'bad')).toMatchObject({ where: 'Send order', runId: bad!.runId });

    await Promise.all([bad!.runId, good!.runId, load, line].map((id) => w.finished(id)));
    const o = await until((x) => of(x, 'bad')!.running === 0 && (of(x, 'stream')?.errors ?? 0) > 0);
    // Five times the same error of one step is one line, and the end of the run adds nothing to it.
    expect(o.groups.filter((g) => g.id === 'bad')).toMatchObject([{ count: 5, runId: bad!.runId, handled: 0 }]);
    expect(of(o, 'bad')).toMatchObject({ errors: 5, failed: 1, passed: 0 });
    expect(of(o, 'good')).toMatchObject({ errors: 0, failed: 0, passed: 1 });
    expect(of(o, 'wf')).toMatchObject({ kind: 'workflow', errors: 1, handled: 1, passed: 1 });
    expect(of(o, 'broken')).toMatchObject({ errors: 1, handled: 0, failed: 1 });
    const { summary } = (await w.invoke('run.get', { runId: load })).run;
    // Too many failed messages end the test as failed, and that is no further error.
    expect(of(o, 'load')).toMatchObject({ errors: summary!.metrics!.failed, failed: 1 });
    expect(of(o, 'line')).toMatchObject({ errors: 5, failed: 1 });
    expect(of(o, 'stream')!.lastText).toMatch(/ECONNREFUSED|connect/i);
    expect((await w.invoke('monitor.now', null)).errors).toBe(o.subjects.reduce((n, s) => n + s.errors, 0));
  });

  it('says why a run failed that never came to a step, and counts no run that was stopped', async () => {
    await setup();
    await w.save('scenarios', {
      id: 'slow',
      name: 'Too slow',
      timeoutMs: 1000,
      graph: chain({ wait: ['delay', { ms: 20_000 }] }),
    });
    const { runId } = await w.invoke('run.start', { scenarioId: 'slow', environmentId: 'sim' });
    await w.finished(runId);
    const o = await until((x) => (of(x, 'slow')?.failed ?? 0) === 1);
    expect(o.groups.filter((g) => g.id === 'slow')).toMatchObject([{ where: '', count: 1, runId }]);
    expect(of(o, 'slow')!.lastText).toContain('1000 ms');

    await w.save('scenarios', {
      id: 'cancelled',
      name: 'Cancelled',
      graph: chain({ wait: ['delay', { ms: 20_000 }] }),
    });
    const stopped = await w.invoke('run.start', { scenarioId: 'cancelled', environmentId: 'sim' });
    await w.invoke('run.cancel', { runId: stopped.runId });
    await w.finished(stopped.runId);
    // Stopping something is no error.
    expect(of(await overview(), 'cancelled')?.errors ?? 0).toBe(0);
  });

  it('counts an outage of a stream with several Workers once', async () => {
    await setup();
    await w.save('systems', { id: 'far', name: 'far', role: 'X' });
    await w.save('channels', {
      id: 'far',
      systemId: 'far',
      name: 'far',
      protocol: 'kafka',
      realConfig: { brokers: `127.0.0.1:${freePort()}`, groupId: 'g' },
    } as Partial<Channel>);
    await w.save('environments', { id: 'mixed', name: 'Mixed', mode: 'hybrid', bindings: { far: 'real' } } as never);
    await w.save(
      'pipelines',
      Pipeline.parse({
        id: 'stream',
        name: 'Cut off',
        environmentId: 'mixed',
        workers: 3,
        graph: graph(
          {
            in: ['source', { channelId: 'far', address: 'a' }],
            out: ['sink', { channelId: 'good', operation: 'request', params: { method: 'POST' }, address: '/x' }],
          },
          ['in>out'],
        ),
      }),
    );
    await w.invoke('pipeline.start', { pipelineId: 'stream' });
    await until((o) => (of(o, 'stream')?.errors ?? 0) > 0);
    // Long enough for the others to have told of it as well.
    await new Promise((r) => setTimeout(r, 3000));
    expect(of(await overview(), 'stream')).toMatchObject({ errors: 1, running: 1 });
  });

  it('does not count the failure of a step again when its workflow goes on after a restart', async () => {
    await setup();
    await w.save('workflows', {
      id: 'wf',
      name: 'Goes on',
      graph: graph(
        {
          start: ['start'],
          check: ['assert', { assertions: [{ left: 'input.n', op: 'eq', right: '1' }] }, { continueOnFail: true }],
          wait: ['delay', { ms: 2500 }],
          end: ['end'],
        },
        ['start>check', 'check>wait', 'wait>end'],
      ),
    } as never);
    const { runId } = await w.invoke('workflow.start', { workflowId: 'wf' });
    await until((o) => (of(o, 'wf')?.errors ?? 0) === 1);
    const { dir } = w;
    await w.stop();
    w = await startControlPlane(dir);
    await w.finished(runId);
    expect(of(await overview(), 'wf')).toMatchObject({ errors: 1, failed: 1, running: 0 });
  });
});
