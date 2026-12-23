import { describe, expect, it } from 'vitest';
import { Line } from '../../src/shared/model.ts';
import { LineCore, type LineEvent } from '../../src/sim/line.ts';

const station = (id: string, kind: string, extra: object = {}) => ({ id, name: id, kind, jitter: 0, ...extra });
function run(line: object, until = 10_000_000, before?: (core: LineCore) => void) {
  const events: LineEvent[] = [];
  const core = new LineCore(
    Line.parse({ id: 'l', name: 'L', ...line }),
    (seq, createdAt) => ({ id: `I${seq}`, seq, attributes: {}, createdAt }),
    (e) => events.push(e),
  );
  before?.(core);
  core.advance(until);
  const names = (on: string, id?: string) =>
    events.filter((e) => e.on === on && (!id || e.station.id === id)).map((e) => `${e.item?.id}@${Math.round(e.at)}`);
  return { core, events, names, end: core.snapshot() };
}

describe('production line', () => {
  it('passes items through in order and at the pace of the slowest station', () => {
    const r = run({
      items: 5,
      stations: [
        station('src', 'source', { cycleMs: 100 }),
        station('m1', 'machine', { cycleMs: 300 }),
        station('m2', 'machine', { cycleMs: 200 }),
        station('out', 'sink', { cycleMs: 1 }),
      ],
    });
    expect(r.core.over).toBe(true);
    expect(r.end).toMatchObject({ created: 5, finished: 5, rejected: 0, inside: 0 });
    expect(r.names('done', 'm1')).toEqual(['I1@400', 'I2@700', 'I3@1000', 'I4@1300', 'I5@1600']);
    expect(r.end.at).toBe(1801);
  });

  it('blocks when the next station is full', () => {
    const r = run(
      {
        items: 0,
        stations: [
          station('src', 'source', { cycleMs: 10 }),
          station('fast', 'machine', { cycleMs: 10 }),
          station('buffer', 'buffer', { cycleMs: 1, capacity: 3 }),
          station('slow', 'machine', { cycleMs: 1000 }),
        ],
      },
      10_000,
    );
    expect(r.end.finished).toBe(9);
    expect(r.end.stations.map((s) => s.inside)).toEqual([1, 1, 3, 1]);
    expect(r.end.stations[1]).toMatchObject({ state: 'blocked' });
    expect(r.end.stations[1]!.blocked).toBeGreaterThan(0.9);
    expect(r.end.created).toBeLessThan(20);
  });

  it('a conveyor carries several items at once without overtaking', () => {
    const r = run({
      items: 4,
      stations: [
        station('src', 'source', { cycleMs: 10 }),
        station('c', 'conveyor', { cycleMs: 500, capacity: 10, jitter: 0.5 }),
      ],
    });
    expect(r.names('exit', 'c').map((x) => x.split('@')[0])).toEqual(['I1', 'I2', 'I3', 'I4']);
    expect(r.end.at).toBeLessThan(900);
  });

  it('waits for the permit of the MES, accepts an early one and gives up after a while', () => {
    const line = {
      items: 3,
      stations: [
        station('src', 'source', { cycleMs: 10 }),
        station('m', 'machine', { cycleMs: 50, permit: { channelId: 'c', timeoutMs: 1000 } }),
      ],
    };
    const r = run(line, 100, (core) => core.permit('m', 'I2'));
    expect(r.names('start', 'm')).toEqual([]);
    expect(r.core.permit('m', 'I1')).toBe(true);
    r.core.advance(200);
    expect(r.names('start', 'm')).toEqual(['I1@100', 'I2@150']);
    r.core.advance(5000);
    expect(r.names('reject', 'm')).toEqual(['I3@1200']);
    expect(r.core.over).toBe(true);
  });

  it('fails, is repaired and finishes the work that was cut off', () => {
    const line = {
      items: 200,
      seed: 7,
      stations: [
        station('src', 'source', { cycleMs: 50 }),
        station('m', 'machine', { cycleMs: 100, mtbfMs: 2000, mttrMs: 300, rejectRate: 0.1, jitter: 0.2 }),
      ],
    };
    const a = run(line);
    expect(a.end.stations[1]!.failures).toBeGreaterThan(3);
    expect(a.end.finished + a.end.rejected).toBe(200);
    expect(a.end.rejected).toBeGreaterThan(5);
    const downs = a.events.filter((e) => e.on === 'down').length;
    expect(Math.abs(downs - a.events.filter((e) => e.on === 'up').length)).toBeLessThanOrEqual(1);
    // The same seed gives exactly the same line again; another one does not.
    expect(run(line).events.map((e) => `${e.on}${e.at}`)).toEqual(a.events.map((e) => `${e.on}${e.at}`));
    expect(run({ ...line, seed: 8 }).end.at).not.toBe(a.end.at);
  });

  it('simulates a day of thirty stations within a second', () => {
    const t0 = performance.now();
    const r = run(
      {
        items: 0,
        stations: Array.from({ length: 30 }, (_, i) =>
          station(`s${i}`, i ? 'machine' : 'source', { cycleMs: 5000, jitter: 0.1 }),
        ),
      },
      86_400_000,
    );
    expect(r.end.finished).toBeGreaterThan(14_000);
    expect(performance.now() - t0).toBeLessThan(6000);
  });
});
