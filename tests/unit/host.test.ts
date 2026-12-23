import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileRequest } from '../../src/engine/services.ts';
import { RemoteSpawner, type Spawned, serveSpawns, type WorkerEvents } from '../../src/host/exec-spawn.ts';
import { FileStore } from '../../src/host/files.ts';
import { Locks } from '../../src/host/locks.ts';
import { Schedules } from '../../src/host/schedules.ts';
import { adoptOldDatabase } from '../../src/host/storage/legacy.ts';

describe('schedules', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const DAY = 86_400_000;
  const schedule = (extra: Record<string, unknown>) => ({
    id: 's',
    enabled: true,
    kind: 'interval',
    cron: '',
    timezone: '',
    everyMs: 1000,
    missed: 'once',
    input: {},
    ...extra,
  });
  const world = (settings: Record<string, unknown>) => {
    let workflows: unknown[] = [];
    const starts: number[] = [];
    const ctx = {
      storage: {
        settings: async () => settings,
        setSetting: async (k: string, v: unknown) => {
          settings[k] = structuredClone(v);
        },
        list: async () => workflows,
      },
      emit: () => {},
    };
    const runtime = { start: async () => starts.push(Date.now()) };
    const make = () => new Schedules(ctx as never, runtime as never);
    return { make, starts, set: (...s: unknown[]) => (workflows = [{ id: 'w', schedules: s }]) };
  };

  it('waits longer than a timer of Node can', async () => {
    vi.useFakeTimers({ now: 0 });
    const { make, starts, set } = world({});
    set(schedule({ everyMs: 30 * DAY }));
    const s = make();
    await s.start();
    await vi.advanceTimersByTimeAsync(29 * DAY);
    expect(starts).toEqual([]);
    await vi.advanceTimersByTimeAsync(32 * DAY);
    expect(starts).toEqual([30 * DAY, 60 * DAY]);
    await s.stop();
  });
  it('keeps its rhythm over a restart and catches up once', async () => {
    vi.useFakeTimers({ now: 0 });
    const { make, starts, set } = world({});
    set(schedule({ everyMs: 1000 }));
    const first = make();
    await first.start();
    await vi.advanceTimersByTimeAsync(1500);
    await first.stop();
    vi.setSystemTime(3700);
    const second = make();
    await second.start();
    expect(starts).toEqual([1000, 3700]);
    await vi.advanceTimersByTimeAsync(400);
    expect(starts).toEqual([1000, 3700, 4000]);
    await second.stop();
  });
  it('misses nothing while it is switched off', async () => {
    vi.useFakeTimers({ now: 100 * DAY });
    const { make, starts, set } = world({ schedules: { 'w/s': 1 } });
    set(schedule({ everyMs: DAY, enabled: false }));
    const first = make();
    await first.start();
    set(schedule({ everyMs: DAY }));
    await first.sync();
    await first.stop();
    const second = make();
    await second.start();
    expect(starts).toEqual([]);
    await second.stop();
  });
});

describe('files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fc-'));
  const request = (r: Partial<FileRequest>): FileRequest => ({
    operation: 'append',
    format: 'csv',
    path: 'a.csv',
    target: '',
    delimiter: ',',
    header: true,
    encoding: 'utf8',
    ...r,
  });
  const files = new FileStore(dir);

  it('adds rows from many sides without losing one', async () => {
    // One for each Worker, as in the app.
    const stores = [new FileStore(dir), new FileStore(dir), new FileStore(dir)];
    for (const [path, format] of [
      ['many.csv', 'csv'],
      ['many.xlsx', 'xlsx'],
    ] as const) {
      await Promise.all(
        Array.from({ length: 30 }, (_, i) => stores[i % 3]!.run(request({ path, format, content: { n: i } }))),
      );
      const rows = (await files.run(request({ operation: 'read', path, format }))) as { n: unknown }[];
      expect(new Set(rows.map((r) => Number(r.n)))).toEqual(new Set(Array.from({ length: 30 }, (_, i) => i)));
      expect(rows).toHaveLength(30);
    }
  });
  it('begins a new line when the last one was left open', async () => {
    writeFileSync(join(dir, 'open.csv'), 'a,b\n1,2');
    await files.run(request({ path: 'open.csv', content: { b: 4, a: 3 } }));
    expect(readFileSync(join(dir, 'open.csv'), 'utf8')).toBe('a,b\n1,2\r\n3,4\r\n');
  });
  it('keeps dates and the name of the sheet, and refuses a book that would lose something', async () => {
    const { default: write } = await import('write-excel-file/node');
    const at = new Date('2026-03-04T00:00:00Z');
    const data = [['when'], [{ type: Date, value: at, format: 'yyyy-mm-dd' }]];
    await write([{ data: data as never, sheet: '생산' }]).toFile(join(dir, 'd.xlsx'));
    await files.run(request({ path: 'd.xlsx', format: 'xlsx', content: { when: 'later' } }));
    const { default: read } = await import('read-excel-file/node');
    expect(await read(join(dir, 'd.xlsx'))).toEqual([{ sheet: '생산', data: [['when'], [at], ['later']] }]);
    await write([
      { data: [['a']] as never, sheet: 'One' },
      { data: [['b']] as never, sheet: 'Two' },
    ]).toFile(join(dir, 'two.xlsx'));
    await expect(files.run(request({ path: 'two.xlsx', format: 'xlsx', content: { a: 1 } }))).rejects.toThrow(
      /single sheet/,
    );
    await write([{ data: [['a'], [{ type: 'Formula', value: '=1+1' }]] as never, sheet: 'F' }]).toFile(
      join(dir, 'f.xlsx'),
    );
    await expect(files.run(request({ path: 'f.xlsx', format: 'xlsx', content: { a: 1 } }))).rejects.toThrow(/formulas/);
  });
  it('adds to a book of its own that has gaps', async () => {
    for (const content of [{ a: 1, b: null, c: 'x' }, { c: true }, { a: '', d: 4 }])
      await files.run(request({ path: 'gaps.xlsx', format: 'xlsx', content }));
    expect(await files.run(request({ operation: 'read', path: 'gaps.xlsx', format: 'xlsx' }))).toEqual([
      { a: 1, b: null, c: 'x', d: null },
      { a: null, b: null, c: true, d: null },
      { a: null, b: null, c: null, d: 4 },
    ]);
  });
  it('says so when EUC-KR cannot hold the content', async () => {
    const write = (content: string) =>
      files.run(request({ operation: 'write', format: 'text', path: 'k.txt', encoding: 'euc-kr', content }));
    await write('조립 완료');
    await expect(write('完了 😀')).rejects.toThrow('EUC-KR');
  });
});

describe('workers in another process', () => {
  /** Both ends, with a line that a test can cut. */
  const world = () => {
    const spawned: { name: string; got: unknown[]; events: WorkerEvents; over: boolean }[] = [];
    const client = new RemoteSpawner();
    const connect = () => {
      const line = {};
      let toClient: (m: unknown) => void = () => {};
      const receive = serveSpawns({ postMessage: (m) => toClient(m) }, (name, _data, events): Spawned => {
        const w = { name, got: [] as unknown[], events, over: false };
        spawned.push(w);
        return {
          postMessage: (m) => w.got.push(m),
          terminate: async () => {
            w.over = true;
          },
        };
      });
      toClient = client.attach({ postMessage: receive }, line);
      return () => client.detach(line);
    };
    const events = () => {
      const seen: unknown[] = [];
      return { seen, message: (m: unknown) => seen.push(m), ended: (e: unknown) => seen.push(e) };
    };
    return { client, connect, spawned, events };
  };
  const data = { filesRoot: '', memoryMb: 1 };

  it('waits for the process, passes messages on and ends what is not needed', () => {
    const { client, connect, spawned, events } = world();
    const e = events();
    const w = client.spawn('one', data, e);
    w.postMessage('early');
    connect();
    expect(spawned[0]!.got).toEqual(['early']);
    spawned[0]!.events.message('answer');
    void w.terminate();
    expect(spawned[0]!.over).toBe(true);
    expect(e.seen).toEqual(['answer']);
  });
  it('reports every worker of a process that died, and begins anew with the next one', () => {
    const { client, connect, spawned, events } = world();
    const cut = connect();
    const [a, b] = [events(), events()];
    const first = client.spawn('a', data, a);
    client.spawn('b', data, b);
    cut();
    for (const e of [a, b]) expect(e.seen).toEqual([{ outOfMemory: false, message: 'The process for flows stopped' }]);
    first.postMessage('lost');
    client.spawn('c', data, events());
    connect();
    expect(spawned.map((s) => s.name)).toEqual(['a', 'b', 'c']);
    expect(spawned[2]!.got).toEqual([]);
  });
});

describe('locks', () => {
  const tick = () => new Promise((r) => setTimeout(r, 2));
  it('keep everybody out until the holder is done, also when one that waited goes away', async () => {
    const locks = new Locks();
    const done = await locks.take(['x'], 'A');
    void locks.take(['x'], 'B');
    const got: string[] = [];
    void locks.take(['x', 'y'], 'C').then(() => got.push('C'));
    await tick();
    locks.releaseAll('B');
    void locks.take(['x'], 'D').then(() => got.push('D'));
    await tick();
    expect(got).toEqual([]);
    done();
    await tick();
    expect(got).toEqual(['C']);
    locks.releaseAll('C');
    await tick();
    expect(got).toEqual(['C', 'D']);
  });
});

describe('the data of version 1', () => {
  it('is copied once, and a file that cannot be read leaves nothing behind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'old-'));
    const at = (name: string) => join(dir, name);
    writeFileSync(at('broken.db'), 'this is not a database at all, only some text');
    writeFileSync(at('empty.db'), '');
    expect(() => adoptOldDatabase(at('new.db'), at('broken.db'))).toThrow();
    expect(() => adoptOldDatabase(at('new.db'), at('empty.db'))).toThrow();
    expect(readdirSync(dir).sort()).toEqual(['broken.db', 'empty.db']);

    const old = new DatabaseSync(at('old.db'));
    const first = readFileSync(join(import.meta.dirname, '../../drizzle/0000_init.sql'), 'utf8');
    old.exec(`${first.replaceAll('--> statement-breakpoint', '')}; PRAGMA user_version = 1`);
    old.exec("INSERT INTO settings VALUES ('language', '\"en\"')");
    old.close();
    // One that cannot be brought up to date is as good as none.
    copyFileSync(at('old.db'), at('damaged.db'));
    const damaged = new DatabaseSync(at('damaged.db'));
    damaged.exec('PRAGMA user_version = 99');
    damaged.close();
    expect(() => adoptOldDatabase(at('new.db'), at('damaged.db'))).toThrow('newer version');
    expect(readdirSync(dir).filter((f) => f.startsWith('new'))).toEqual([]);
    const before = readFileSync(at('old.db'));
    expect(adoptOldDatabase(at('new.db'), at('old.db'))).toBe(true);
    expect(adoptOldDatabase(at('new.db'), at('old.db'))).toBe(false);
    expect(readFileSync(at('old.db')).equals(before)).toBe(true);
    expect(existsSync(at('new.db.part'))).toBe(false);
  });
});
