import { describe, expect, it } from 'vitest';
import { shapeOf, Tally } from '../../src/core/tally.ts';
import { ErrorLog } from '../../src/host/errors.ts';
import type { OpenRuns } from '../../src/host/storage/storage.ts';

const MINUTE = 60_000;
/** A log on a clock of its own, with a disk that outlives it. */
function world(open: OpenRuns[] = []) {
  const disk = new Map<number, unknown>();
  const clock = { now: 1_000 * MINUTE };
  const storage = {
    addMetrics: async (items: { ts: number; data: unknown }[]) => {
      for (const { ts, data } of items) disk.set(ts, structuredClone(data));
    },
    metrics: async (_: string, since: number) =>
      [...disk].filter(([ts]) => ts >= since).map(([ts, data]) => ({ ts, data })),
    openRuns: async () => open,
  };
  const make = () => new ErrorLog(storage as never, () => clock.now);
  const pass = (log: ErrorLog, ms: number) => {
    for (const end = clock.now + ms; clock.now < end; ) {
      clock.now += 1000;
      log.tick();
    }
  };
  return { disk, clock, make, pass };
}
const a = { kind: 'scenario', id: 'a', name: 'A', runId: 'r1' } as const;
const b = { kind: 'load', id: 'b', name: 'B', runId: 'r2' } as const;

describe('errors that are the same', () => {
  it('differ in numbers and IDs, but not in the status or the code', () => {
    expect(shapeOf('Order WO-17 is late by 30 ms')).toBe(shapeOf('Order WO-9 is late by 1200 ms'));
    expect(shapeOf('Run 0b8f9f0e-7a43-4c56-9a51-0d7a3b1c2d3e stopped')).toBe('Run # stopped');
    expect(shapeOf('Status 503')).not.toBe(shapeOf('Status 404'));
    expect(shapeOf('ORA-00942: no table')).not.toBe(shapeOf('ORA-01017: no table'));
  });
  it('are counted together, and a flood of different ones stays small', () => {
    const t = new Tally();
    for (let i = 0; i < 1000; i++) t.add(`Order ${i} was refused`, 'sink');
    t.add('Order 1 was refused', 'other', 2);
    expect(t.take()).toEqual([
      { nodeId: 'sink', text: 'Order 999 was refused', count: 1000 },
      { nodeId: 'other', text: 'Order 1 was refused', count: 2 },
    ]);
    expect(t.take()).toEqual([]);
    for (let i = 0; i < 1000; i++) t.add('x'.repeat(i + 1), 'sink');
    const all = t.take();
    expect(all.length).toBeLessThan(60);
    expect(all.reduce((n, e) => n + e.count, 0)).toBe(1000);
    // What is left over does not pretend to be one of them.
    expect(all.at(-1)).toEqual({ nodeId: 'sink', text: '', count: 950 });
  });
  it('never cut a password in half where it is hidden later', () => {
    const t = new Tally();
    t.add(`${'x'.repeat(485)} the-hidden-word was refused`);
    expect(t.take()[0]!.text).toContain('the-hidden-word');
  });
});

describe('the overview of errors', () => {
  it('puts everything side by side, with when and where it went wrong', async () => {
    const { make, pass, clock } = world([
      { kind: 'scenario', id: 'a', name: 'A', running: 1, waiting: 0 },
      { kind: 'pipeline', id: 'd', name: 'D', running: 1, waiting: 0 },
    ]);
    const log = make();
    log.add(a, 'Order 1 was refused', { where: 'Send' });
    log.ended(a, 'failed');
    pass(log, 5 * MINUTE);
    log.add({ ...a, runId: 'r9' }, 'Order 2 was refused', { where: 'Send', handled: true });
    log.add(b, 'Status 503', { count: 40 });
    log.ended(a, 'aborted');
    log.ended(a, 'cancelled');
    for (let i = 0; i < 5; i++) log.ended({ kind: 'workflow', id: 'c', name: 'C' }, 'passed');
    const o = await log.overview(10);
    expect(o.subjects.map((s) => [s.id, s.errors, s.handled, s.running, s.failed, s.passed])).toEqual([
      ['a', 2, 1, 1, 2, 0],
      ['b', 40, 0, 0, 0, 0],
      ['d', 0, 0, 1, 0, 0],
      ['c', 0, 0, 0, 0, 5],
    ]);
    expect(o.subjects[0]).toMatchObject({ lastText: 'Order 2 was refused', lastTs: clock.now, groups: 1 });
    const { series } = o.subjects[0]!;
    expect(series).toHaveLength(60);
    expect(series[59]).toBe(1);
    expect(series[59 - 30]).toBe(1);
    expect(o.groups).toHaveLength(2);
    expect(o.groups.find((g) => g.id === 'a')).toMatchObject({
      where: 'Send',
      count: 2,
      runId: 'r9',
      firstTs: clock.now - 5 * MINUTE,
      lastTs: clock.now,
    });
    expect(log.lately).toBe(42);
    pass(log, 11 * MINUTE);
    expect(log.lately).toBe(0);
    expect(await log.overview(10)).toMatchObject({ groups: [], subjects: [{ failed: 0 }, { failed: 0 }] });
  });

  it('gives the number beside the page and the page the same count, whenever it is asked', async () => {
    const { make, pass } = world();
    const log = make();
    for (let second = 0; second < 900; second++) {
      log.add(b, 'Status 503', { count: 20 });
      pass(log, 1000);
      if (second % 7 === 0) expect((await log.overview(10)).subjects[0]!.errors).toBe(log.lately);
    }
  });

  it('counts each error once, from memory and from the disk, also after a restart', async () => {
    const { make, pass, disk, clock } = world();
    const log = make();
    // Two hours, several times a minute: the first of them has left the memory.
    for (let i = 0; i < 480; i++) {
      log.add(a, 'It broke');
      log.ended(a, 'failed');
      pass(log, MINUTE / 4);
    }
    const total = async (l: ErrorLog, minutes: number) => {
      const [s] = (await l.overview(minutes)).subjects;
      expect(s?.failed).toBe(s?.errors);
      return s?.errors ?? 0;
    };
    expect(await total(log, 1440)).toBe(480);
    expect(Math.abs((await total(log, 60)) - 238)).toBeLessThan(5);
    // Written by the minute, however often something happens in it.
    expect(disk.size).toBeLessThan(123);
    log.add(a, 'It broke');
    log.ended(a, 'failed');
    await log.stop();
    // Again within the same minute, which must not cost what is there.
    clock.now += 2000;
    const next = make();
    expect(await total(next, 1440)).toBe(481);
    next.add(a, 'It broke');
    next.ended(a, 'failed');
    pass(next, 10_000);
    expect(await total(next, 1440)).toBe(482);
    pass(next, 70 * MINUTE);
    expect(await total(next, 1440)).toBe(482);
  });

  it('loses seconds and not a minute when the app dies', async () => {
    const { make, pass } = world();
    const log = make();
    for (let i = 0; i < 4; i++) {
      log.add(a, 'It broke');
      pass(log, 10_000);
    }
    expect((await make().overview(10)).subjects[0]!.errors).toBe(4);
  });

  it('keeps the same error of thousands of runs as one', async () => {
    const { make, pass, disk } = world();
    const log = make();
    for (let i = 0; i < 5000; i++) log.add({ ...a, runId: `r${i}` }, 'It broke');
    pass(log, 10_000);
    expect([...disk.values()]).toMatchObject([{ rows: [{ count: 5000, runId: 'r4999' }] }]);
    expect((await log.overview(10)).subjects[0]!.errors).toBe(5000);
  });

  it('shows what is wrong elsewhere beside something that fails in hundreds of ways', async () => {
    const { make, pass, disk } = world();
    const log = make();
    const word = (n: number) => String.fromCharCode(...[...String(n)].map((d) => 97 + Number(d)));
    log.add(b, 'Status 503');
    for (let k = 0; k < 40; k++) {
      for (let i = 0; i < 100; i++) log.add(a, `Refused ${word(k * 100 + i)}`, { where: `Step ${i}` });
      pass(log, 10_000);
    }
    for (const w of disk.values()) expect((w as { rows: unknown[] }).rows.length).toBeLessThan(30);
    const o = await log.overview(10);
    expect(o.groups.length).toBeLessThanOrEqual(200);
    expect(o.groupCount).toBeGreaterThan(200);
    expect(o.groups.find((g) => g.id === 'b')).toMatchObject({ text: 'Status 503' });
    expect(o.subjects.find((s) => s.id === 'a')!.errors).toBe(4000);
    // What could not be kept apart names no step, no run and no text that is only true for one of them.
    expect(o.groups.find((g) => g.text === '')).toMatchObject({ id: 'a', where: '', runId: '', count: 3200 });
  });
});
