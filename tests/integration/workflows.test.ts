import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Limits } from '../../src/shared/ipc.ts';
import { type FlowGraph, Workflow } from '../../src/shared/model.ts';
import { behavior, rule } from '../helpers/bench.ts';
import { startControlPlane } from '../helpers/control-plane.ts';
import { chain, graph } from '../helpers/graph.ts';
import { freePort } from '../helpers/worker-pool.ts';

let w: Awaited<ReturnType<typeof startControlPlane>>;
afterEach(async () => {
  await w?.stop();
});
const eq = (left: string, right: string) => ({ left, op: 'eq', right });
const flow = (id: string, g: FlowGraph, extra: Partial<Workflow> = {}) =>
  w.save('workflows', Workflow.parse({ id, name: id, graph: g, ...extra }));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const steps = async (runId: string, nodeId?: string) =>
  (await w.invoke('run.steps', { runId, ...(nodeId ? { nodeId } : {}), limit: 1000 })).items;

/** A counter behind HTTP, to see how often something really happened. */
async function counter() {
  const port = freePort();
  await w.save('systems', { id: 'erp', name: 'ERP', role: 'ERP' });
  await w.save('channels', {
    id: 'erp',
    systemId: 'erp',
    name: 'ERP',
    protocol: 'rest',
    virtualConfig: { port },
    ...behavior(rule('**', [{ type: 'reply', status: '200', payload: '{"n":{{$seq}}}' }])),
  });
  return { channelId: 'erp', operation: 'request', params: { method: 'POST' }, address: '/x', payload: '{}' };
}

describe('workflow runtime', () => {
  it('hands input in and a result out, also between workflows', async () => {
    w = await startControlPlane();
    await flow('double', chain({ s: ['set', { values: { twice: '{{input.n}}{{input.n}}' } }] }), {
      output: '{"twice": "{{twice}}"}',
    });
    await flow(
      'parent',
      chain({
        call: ['workflow', { workflowId: 'double', input: { n: '{{input.n}}' }, saveAs: 'child' }],
        check: ['assert', { assertions: [eq('child.payload.twice', '77')] }],
      }),
      { output: '{{child.payload.twice}}' },
    );
    const r = await w.workflow('parent', { n: 7 });
    expect(r).toMatchObject({ status: 'passed', run: { kind: 'workflow', origin: 'user' } });
    expect(r.run.summary!.output).toBe('77');
    const child = await w.invoke('run.list', { kind: 'workflow', subjectId: 'double' });
    expect(child.items[0]).toMatchObject({ origin: `run ${r.runId}`, status: 'passed' });
  });

  it('refuses endless calls and a workflow with problems', async () => {
    w = await startControlPlane();
    await flow('a', chain({ c: ['workflow', { workflowId: 'b' }] }));
    await expect(w.invoke('workflow.start', { workflowId: 'a' })).rejects.toMatchObject({ code: 'invalidWorkflow' });
    await flow('b', chain({ c: ['workflow', { workflowId: 'a' }] }));
    const r = await w.workflow('a');
    expect(r.status).toBe('failed');
    expect((await w.invoke('run.list', { kind: 'workflow' })).total).toBeLessThan(15);
  });

  it('writes and reads files only inside its folder', async () => {
    w = await startControlPlane();
    await flow(
      'files',
      chain({
        rows: ['set', { values: { rows: '[{"id":1,"name":"가, \\"나\\""},{"id":2,"name":"b"}]' } }],
        write: ['file', { operation: 'write', format: 'csv', path: 'out/a.csv', content: '{{rows}}' }],
        more: ['file', { operation: 'append', format: 'csv', path: 'out/a.csv', content: '{"name":"c","id":3}' }],
        read: ['file', { operation: 'read', format: 'csv', path: 'out/a.csv', saveAs: 'got' }],
        book: ['file', { operation: 'write', format: 'xlsx', path: 'out/a.xlsx', content: '{{got.payload}}' }],
        sheet: ['file', { operation: 'read', format: 'xlsx', path: 'out/a.xlsx', saveAs: 'sheet' }],
        list: ['file', { operation: 'list', path: 'out/*', saveAs: 'list' }],
        check: [
          'assert',
          {
            assertions: [
              eq('got.payload.0.name', '가, "나"'),
              eq('got.payload.2.id', '3'),
              eq('sheet.payload.2.name', 'c'),
              eq('list.payload.length', '2'),
            ],
          },
        ],
      }),
    );
    const r = await w.workflow('files');
    expect(r.error).toBe('');
    expect(readFileSync(join(w.dir, 'files/out/a.csv'), 'utf8')).toBe('id,name\r\n1,"가, ""나"""\r\n2,b\r\n3,c\r\n');

    writeFileSync(join(w.dir, 'secret.txt'), 'x');
    mkdirSync(join(w.dir, 'elsewhere'));
    symlinkSync(join(w.dir, 'elsewhere'), join(w.dir, 'files/link'));
    symlinkSync(join(w.dir, 'elsewhere/new.txt'), join(w.dir, 'files/dangling'));
    for (const path of ['../secret.txt', '/etc/passwd', 'link/a.txt', 'dangling', 'out/../../secret.txt']) {
      for (const operation of ['read', 'write', 'delete']) {
        await flow('out', chain({ f: ['file', { operation, format: 'text', path, content: 'y' }] }));
        const bad = await w.workflow('out');
        expect([path, operation, bad.status]).toEqual([path, operation, 'failed']);
      }
    }
    expect(readFileSync(join(w.dir, 'secret.txt'), 'utf8')).toBe('x');
    expect(existsSync(join(w.dir, 'elsewhere/new.txt'))).toBe(false);
  });

  it('takes the error way out when a step fails', async () => {
    w = await startControlPlane();
    await flow(
      'e',
      graph(
        {
          s: ['start'],
          f: ['file', { operation: 'read', format: 'text', path: 'none.txt' }],
          bad: ['set', { values: { what: '{{error.message}}' } }],
          e1: ['end'],
          e2: ['end'],
        },
        ['s>f', 'f>e1', 'f:error>bad', 'bad>e2'],
      ),
      { output: '{{what}}' },
    );
    const r = await w.workflow('e');
    expect(r.status).toBe('passed');
    expect(r.run.summary!.output).toMatch(/does not exist: none.txt/);
  });

  it('goes on after a restart without repeating finished steps', async () => {
    w = await startControlPlane();
    const call = await counter();
    const g = chain({
      one: ['action', { ...call, saveAs: 'one' }],
      id: ['set', { values: { id: '{{$uuid}}' } }],
      slow: ['delay', { ms: 1500 }],
      two: ['action', { ...call, payload: '{"id":"{{id}}"}' }],
    });
    await flow('w', g, { output: '{"one":{{one.payload.n}},"id":"{{id}}"}' });
    const { runId } = await w.invoke('workflow.start', { workflowId: 'w' });
    while ((await steps(runId, 'id')).length === 0) await wait(20);
    await w.stop();
    const db = new DatabaseSync(join(w.dir, 'flowcraft.db'));
    const kept = db.prepare('SELECT key, value FROM run_state').all() as { key: string; value: Uint8Array }[];
    db.close();
    expect(kept.map((k) => k.key)).toContain('one@');
    // What a workflow knows is not readable in the database.
    for (const k of kept) expect(Buffer.from(k.value).toString('latin1')).not.toContain('payload');
    // The definition may change meanwhile; this run keeps its own.
    w = await startControlPlane(w.dir);
    const done = await w.finished(runId);
    expect(done).toMatchObject({ status: 'passed', error: '' });
    expect(await steps(runId, 'one')).toHaveLength(1);
    const [two] = await steps(runId, 'two');
    const { run } = await w.invoke('run.get', { runId });
    expect((two!.data as { request: { payload: unknown } }).request.payload).toEqual({
      id: (run.summary!.output as { id: string }).id,
    });
    expect(await w.storage.state(runId)).toEqual([]);
  });

  it('continues loops where they were, with the same correlation IDs', async () => {
    w = await startControlPlane();
    const call = await counter();
    await flow(
      'loop',
      graph({ s: ['start'], l: ['loop', { count: 30 }], a: ['action', call], d: ['delay', { ms: 50 }], e: ['end'] }, [
        's>l',
        'l:body>a',
        'a>d',
        'd>l',
        'l:done>e',
      ]),
    );
    const { runId } = await w.invoke('workflow.start', { workflowId: 'loop' });
    while ((await steps(runId, 'a')).length < 5) await wait(20);
    await w.stop();
    w = await startControlPlane(w.dir);
    expect((await w.finished(runId)).status).toBe('passed');
    const all = await steps(runId, 'a');
    expect(all.map((s) => s.iteration)).toEqual(Array.from({ length: 30 }, (_, i) => `${i}`));
    expect(new Set(all.map((s) => s.correlationId)).size).toBe(30);
  });

  it('does not repeat a step that must never run twice', async () => {
    w = await startControlPlane();
    const call = await counter();
    const channel = (await w.invoke('entity.list', { kind: 'channels' }))[0] as never as Record<string, unknown>;
    await w.save('channels', {
      ...channel,
      ...behavior(rule('**', [{ type: 'reply', status: '200', payload: '{}', delayMs: 3000 }])),
    });
    await flow('once', chain({ pay: ['action', call, { repeatable: false }] }));
    const { runId } = await w.invoke('workflow.start', { workflowId: 'once' });
    while (!(await w.storage.state(runId)).some((s) => s.key === 'pay@')) await wait(20);
    await w.stop();
    w = await startControlPlane(w.dir);
    const r = await w.finished(runId);
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/never run twice/);
    // After the user has checked, it can go on by hand.
    await w.save('channels', { ...channel });
    w.events.length = 0;
    await w.invoke('workflow.retry', { runId, useLatest: true });
    expect((await w.finished(runId)).status).toBe('passed');
  });

  it('can go on from the step that failed, with a corrected definition', async () => {
    w = await startControlPlane();
    const call = await counter();
    const g = (right: string) =>
      chain({
        one: ['action', { ...call, saveAs: 'one' }],
        check: ['assert', { assertions: [eq('one.status', right)] }],
      });
    await flow('w', g('999'));
    const r = await w.workflow('w');
    expect(r.status).toBe('failed');
    await flow('w', g('200'));
    w.events.length = 0;
    await w.invoke('workflow.retry', { runId: r.runId });
    expect((await w.finished(r.runId)).status).toBe('failed');
    w.events.length = 0;
    await w.invoke('workflow.retry', { runId: r.runId, useLatest: true });
    expect((await w.finished(r.runId)).status).toBe('passed');
    expect(await steps(r.runId, 'one')).toHaveLength(1);
  });

  it('holds the limits, keeps the rest in line and lets every workflow have its turn', async () => {
    w = await startControlPlane();
    await w.invoke('settings.set', {
      limits: { ...(await w.invoke('settings.get', null)).limits, workflowRuns: 4 },
    });
    await flow('busy', chain({ d: ['delay', { ms: 300 }] }), { maxConcurrent: 100, maxQueued: 12 });
    await flow('other', chain({ d: ['delay', { ms: 10 }] }), { maxConcurrent: 1 });
    const busy = await Promise.all(
      Array.from({ length: 12 }, () => w.invoke('workflow.start', { workflowId: 'busy' })),
    );
    const other = await w.invoke('workflow.start', { workflowId: 'other' });
    await wait(100);
    const now = await w.invoke('run.list', { status: 'running' });
    expect(now.total).toBeLessThanOrEqual(4);
    await w.finished(other.runId);
    // The other one did not have to wait for all twelve.
    expect((await w.invoke('run.list', { subjectId: 'busy', status: 'queued' })).total).toBeGreaterThan(0);
    await Promise.all(busy.map((b) => w.finished(b.runId)));
    await flow('full', chain({ d: ['delay', { ms: 60_000 }] }), { maxConcurrent: 1, maxQueued: 1 });
    const first = await w.invoke('workflow.start', { workflowId: 'full' });
    const second = await w.invoke('workflow.start', { workflowId: 'full' });
    await expect(w.invoke('workflow.start', { workflowId: 'full' })).rejects.toMatchObject({ code: 'queueFull' });
    for (const x of [second, first]) await w.invoke('run.cancel', { runId: x.runId });
    expect((await w.finished(first.runId)).status).toBe('cancelled');
    expect((await w.finished(second.runId)).status).toBe('cancelled');
  });

  it('keeps five hundred runs going at once', async () => {
    w = await startControlPlane();
    await w.invoke('settings.set', { limits: Limits.parse({ workflowRuns: 500 }) });
    await flow('many', chain({ pause: ['delay', { ms: 4000 }], set: ['set', { values: { n: '{{input.n}}' } }] }), {
      maxConcurrent: 500,
      output: '{{n}}',
    });
    const runs = await Promise.all(
      Array.from({ length: 500 }, (_, n) => w.invoke('workflow.start', { workflowId: 'many', input: { n } })),
    );
    let most = 0;
    while (most < 500) most = Math.max(most, (await w.invoke('monitor.now', null)).workflows.active);
    const ended = await Promise.all(runs.map((r) => w.finished(r.runId)));
    expect(ended.every((e) => e.status === 'passed')).toBe(true);
  });
  it('parents that wait do not block their children', async () => {
    w = await startControlPlane();
    await w.invoke('settings.set', {
      limits: { ...(await w.invoke('settings.get', null)).limits, workflowRuns: 2 },
    });
    await flow('child', chain({ d: ['delay', { ms: 20 }] }));
    await flow('parent', chain({ c: ['workflow', { workflowId: 'child' }] }));
    const all = await Promise.all(Array.from({ length: 8 }, () => w.workflow('parent')));
    expect(all.every((r) => r.status === 'passed')).toBe(true);
  });

  it('several calls at once take and give back a single place', async () => {
    w = await startControlPlane();
    await flow('child', chain({ d: ['delay', { ms: 20 }] }));
    const call = ['workflow', { workflowId: 'child' }] as const;
    await flow(
      'parent',
      graph({ s: ['start'], f: ['fork'], a: [...call], b: [...call], c: [...call], j: ['join'], e: ['end'] }, [
        's>f',
        'f>a',
        'f>b',
        'f>c',
        'a>j',
        'b>j',
        'c>j',
        'j>e',
      ]),
      { maxConcurrent: 1 },
    );
    for (let i = 0; i < 4; i++) expect((await w.workflow('parent')).status).toBe('passed');
  });

  it('counts parents that wait, and lets children in although the line is full', async () => {
    w = await startControlPlane();
    await flow('slow', chain({ d: ['delay', { ms: 150 }] }), { maxConcurrent: 1, maxQueued: 1 });
    await flow('parent', chain({ c: ['workflow', { workflowId: 'slow' }] }), { maxConcurrent: 4 });
    const all = await Promise.all(
      Array.from({ length: 8 }, () => w.invoke('workflow.start', { workflowId: 'parent' })),
    );
    await wait(300);
    const { total } = await w.invoke('run.list', { subjectId: 'parent', status: 'queued' });
    // Four are under way, and at most one of them is over already.
    expect(total).toBeGreaterThanOrEqual(2);
    for (const { runId } of all) expect((await w.finished(runId)).status).toBe('passed');
  });

  it('cancelling one run leaves those on the same worker alone', async () => {
    w = await startControlPlane();
    await w.invoke('settings.set', {
      limits: { ...(await w.invoke('settings.get', null)).limits, workflowWorkers: 1 },
    });
    const loop = (n: number) =>
      graph(
        {
          s: ['start'],
          l: ['loop', { kind: 'count', count: n }],
          a: ['set', { values: { a: '{{loop.index}}' } }],
          e: ['end'],
        },
        ['s>l', 'l:body>a', 'a>l', 'l:done>e'],
      );
    await flow('steady', loop(4000));
    await flow('victim', loop(100_000));
    const steady = await Promise.all([1, 2].map(() => w.invoke('workflow.start', { workflowId: 'steady' })));
    for (let i = 0; i < 5; i++) {
      const v = await w.invoke('workflow.start', { workflowId: 'victim' });
      await wait(60);
      await w.invoke('run.cancel', { runId: v.runId });
    }
    for (const { runId } of steady) expect((await w.finished(runId)).status).toBe('passed');
  });

  it('trying again repeats what failed, once, also in the workflows it had called', async () => {
    w = await startControlPlane();
    const read = (path: string, extra = {}) => ['file', { operation: 'read', format: 'text', path }, extra] as const;
    await flow(
      'child',
      chain({
        r: [...read('gate.txt')],
        n: ['file', { operation: 'append', format: 'text', path: 'ran.txt', content: 'x' }],
      }),
    );
    await flow('parent', chain({ c: ['workflow', { workflowId: 'child' }] }));
    await flow(
      'lenient',
      chain({ r: [...read('gate.txt', { continueOnFail: true })], z: ['set', { values: { a: '1' } }] }),
    );
    const failed = await w.workflow('parent');
    const half = await w.workflow('lenient');
    expect([failed.status, half.status]).toEqual(['failed', 'failed']);
    mkdirSync(join(w.dir, 'files'), { recursive: true });
    writeFileSync(join(w.dir, 'files/gate.txt'), 'ok');
    w.events.length = 0;
    const again = () => w.invoke('workflow.retry', { runId: failed.runId, useLatest: false });
    const both = await Promise.allSettled([again(), again()]);
    expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await w.finished(failed.runId)).status).toBe('passed');
    expect(readFileSync(join(w.dir, 'files/ran.txt'), 'utf8')).toBe('x');
    expect((await w.invoke('run.list', { subjectId: 'child' })).total).toBe(1);
    await w.invoke('workflow.retry', { runId: half.runId, useLatest: false });
    expect((await w.finished(half.runId)).status).toBe('passed');
  });

  it('starts although the definitions of one run are gone', async () => {
    w = await startControlPlane();
    await flow('long', chain({ d: ['delay', { ms: 300 }] }));
    await flow('other', chain({ d: ['delay', { ms: 301 }] }));
    const lost = await w.invoke('workflow.start', { workflowId: 'long' });
    const kept = await w.invoke('workflow.start', { workflowId: 'other' });
    await wait(50);
    await w.stop();
    const db = new DatabaseSync(join(w.dir, 'flowcraft.db'));
    db.exec(`DELETE FROM snapshots WHERE data LIKE '%"id":"long"%'`);
    db.close();
    w = await startControlPlane(w.dir);
    expect((await w.finished(kept.runId)).status).toBe('passed');
    const { items } = await w.invoke('run.list', { subjectId: 'long' });
    expect(items).toMatchObject([{ id: lost.runId, status: 'aborted' }]);
  });

  it('starts by schedule and catches up once', async () => {
    w = await startControlPlane();
    const s = { id: 's', kind: 'interval' as const, everyMs: 1000, missed: 'once' as const, input: { a: '1' } };
    await flow('timed', chain({}), { schedules: [s as never], output: '{{input.a}}' });
    await wait(1300);
    const first = await w.invoke('run.list', { subjectId: 'timed' });
    expect(first.total).toBe(1);
    expect(first.items[0]!.origin).toBe('schedule');
    await flow('timed', chain({}), { schedules: [{ ...s, everyMs: 3000 } as never] });
    await w.stop();
    await wait(2500);
    w = await startControlPlane(w.dir);
    await wait(500);
    expect((await w.invoke('run.list', { subjectId: 'timed' })).total).toBe(2);
    expect((await w.invoke('schedule.preview', { schedule: { id: 'x', cron: '0 9 * * 1-5' } })).next).toHaveLength(5);
    expect((await w.invoke('schedule.preview', { schedule: { id: 'x', cron: 'nonsense' } })).error).not.toBe('');
  });
});
