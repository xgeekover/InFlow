import { describe, expect, it } from 'vitest';
import { shapeOf, Tally } from '../../src/core/tally.ts';
import { ErrorLog } from '../../src/host/errors.ts';
import type { RunCount } from '../../src/host/storage/storage.ts';

const MINUTE = 60_000;
/** A log on a clock of its own, with a disk that outlives it. */
function world(counts: RunCount[] = []) {
  const disk: { subject: string; ts: number; data: unknown }[] = [];
  const clock = { now: 1_000 * MINUTE };
  const storage = {
    addMetrics: async (items: typeof disk) => void disk.push(...structuredClone(items)),
    metrics: async (_: string, since: number) => disk.filter((d) => d.ts >= since),
    runCounts: async () => counts,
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
  });
});

describe('the overview of errors', () => {
  it('puts everything side by side, with when and where it went wrong', async () => {
    const { make, pass, clock } = world([
      { ...count('scenario', 'a', 'A'), running: 1, failed: 2 },
      { ...count('workflow', 'c', 'C'), passed: 5 },
      { ...count('pipeline', 'd', 'D'), running: 1 },
    ]);
    const log = make();
    log.add(a, 'Order 1 was refused', { where: 'Send' });
    pass(log, 5 * MINUTE);
    log.add({ ...a, runId: 'r9' }, 'Order 2 was refused', { where: 'Send', handled: true });
    log.add(b, 'Status 503', { count: 40 });
    const o = await log.overview(10);
    expect(o.subjects.map((s) => [s.id, s.errors, s.handled, s.running, s.failed, s.passed])).toEqual([
      ['a', 2, 1, 1, 2, 0],
      ['b', 40, 0, 0, 0, 0],
      ['d', 0, 0, 1, 0, 0],
      ['c', 0, 0, 0, 0, 5],
    ]);
    expect(o.subjects[0]).toMatchObject({ lastText: 'Order 2 was refused', runId: 'r9', lastTs: clock.now });
    const { series } = o.subjects[0]!;
    expect(series).toHaveLength(60);
    expect(series[59]).toBe(1);
    expect(series[59 - 30]).toBe(1);
    expect(o.groups).toHaveLength(2);
    expect(o.groups.find((g) => g.id === 'a')).toMatchObject({
      where: 'Send',
      count: 2,
      runs: 2,
      firstTs: clock.now - 5 * MINUTE,
      lastTs: clock.now,
    });
    expect(log.lately).toBe(42);
    pass(log, 11 * MINUTE);
    expect(log.lately).toBe(0);
    expect((await log.overview(10)).groups).toEqual([]);
  });

  it('counts each error once, from memory and from the disk, also after a restart', async () => {
    const { make, pass, disk, clock } = world();
    const log = make();
    // Two hours: the first of them has left the memory.
    for (let i = 0; i < 120; i++) {
      log.add(a, 'It broke');
      pass(log, MINUTE);
    }
    const total = async (l: ErrorLog, minutes: number) => (await l.overview(minutes)).subjects[0]?.errors ?? 0;
    expect(await total(log, 1440)).toBe(120);
    expect(await total(log, 60)).toBeGreaterThan(57);
    expect(await total(log, 60)).toBeLessThan(61);
    log.add(a, 'It broke');
    await log.stop();
    expect(disk).toHaveLength(121);
    clock.now += 2000;
    const next = make();
    expect(await total(next, 1440)).toBe(121);
    next.add(a, 'It broke');
    expect(await total(next, 1440)).toBe(122);
  });

  it('keeps a storm of errors small and loses none of the count', async () => {
    const { make, pass, disk } = world();
    const log = make();
    for (let i = 0; i < 5000; i++) log.add({ ...a, runId: `r${i}` }, 'It broke');
    pass(log, 10_000);
    expect((disk[0]!.data as unknown[]).length).toBeLessThan(510);
    expect((await log.overview(10)).subjects[0]!.errors).toBe(5000);
  });
});
function count(kind: RunCount['kind'], id: string, name: string): RunCount {
  return { kind, id, name, startedAt: 0, running: 0, waiting: 0, passed: 0, failed: 0 };
}
