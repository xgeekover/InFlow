import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { type DataJob, DataPlane } from '../../src/host/data-plane.ts';
import { adoptOldDatabase } from '../../src/host/storage/legacy.ts';
import { Storage } from '../../src/host/storage/storage.ts';
import type { RunSnapshot } from '../../src/shared/ipc.ts';
import type { CrashJob } from '../helpers/crash-worker.ts';

/** How many of the migrations version 1 came with. */
const V1_MIGRATIONS = 1;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('data plane', () => {
  const world = () => {
    const seen: string[] = [];
    const plane = new DataPlane({
      report: (_id, name) => seen.push(name),
      state: (_id, state, _reason, restarts) => seen.push(`${state} ${restarts}`),
      ask: async () => null,
    });
    const job = (at: CrashJob['at'], parts = 1): DataJob => ({
      id: 'j',
      // Next to the helpers instead of next to the Workers of the app.
      type: '../../../tests/helpers/crash' as DataJob['type'],
      parts: Array.from({ length: parts }, () => ({ at }) satisfies CrashJob),
      memoryMb: 64,
      restart: true,
    });
    return { plane, seen, job };
  };
  it('leaves nothing running when a start fails', async () => {
    const { plane, seen, job } = world();
    await expect(plane.start(job('begin'))).rejects.toThrow('stopped');
    await wait(1500);
    expect(seen).toEqual(['start']);
    await expect(plane.stop('j')).rejects.toThrow('not running');
  });
  it('counts a crash once and waits longer each time', async () => {
    const { plane, seen, job } = world();
    await plane.start(job('laterBegin'));
    await plane.crash('j');
    await wait(4200);
    // After 1 s and after 2 s more.
    expect(seen.filter((s) => s === 'start')).toHaveLength(3);
    expect(seen.at(-1)).toBe('restarting 3');
    await plane.stop('j');
    seen.length = 0;
    await wait(4200);
    expect(seen).toEqual([]);
  }, 15_000);
  it('ends what was still starting when it is stopped', async () => {
    const { plane, job } = world();
    const starting = plane.start(job('never', 4)).then(
      () => 'started',
      () => 'given up',
    );
    await wait(30);
    await plane.stop('j');
    expect(await starting).toBe('given up');
  });
});

describe('data from when the app was called InFlow', () => {
  it('keeps the address of a virtual OPC UA server that never had a path of its own', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'inflow-')), 'inflow.db');
    new Storage(file).close();
    const db = new DatabaseSync(file);
    // Version 2.2.1 had the first three migrations. The fourth changes no table.
    db.exec(`PRAGMA user_version = 3;
      INSERT INTO systems (id, name, role, description) VALUES ('plc', 'PLC', 'PLC', '');
      INSERT INTO channels (id, system_id, name, protocol, virtual_config, codec, correlation, behavior)
      VALUES ('unset', 'plc', 'c', 'opcua', '{"port":48400}', '{}', '{}', '{}'),
             ('own', 'plc', 'c', 'opcua', '{"port":48400,"path":"/UA/Own"}', '{}', '{}', '{}')`);
    db.close();
    new Storage(file).close();
    const after = new DatabaseSync(file, { readOnly: true });
    const configs = after.prepare('SELECT virtual_config AS c FROM channels ORDER BY id').all();
    after.close();
    expect(configs.map((r) => JSON.parse(String(r.c)).path)).toEqual(['/UA/Own', '/UA/InFlow']);
  });
});

describe('data of version 1', () => {
  /** The first migrations are what version 1 had. */
  const old = () => {
    const file = join(mkdtempSync(join(tmpdir(), 'old-')), 'workbench.db');
    const db = new DatabaseSync(file);
    const dir = join(import.meta.dirname, '../../drizzle');
    const { entries } = JSON.parse(readFileSync(join(dir, 'meta/_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    const mine = entries.slice(0, V1_MIGRATIONS);
    for (const { tag } of mine)
      for (const s of readFileSync(join(dir, `${tag}.sql`), 'utf8').split('--> statement-breakpoint')) db.exec(s);
    db.exec(`PRAGMA user_version = ${mine.length}`);
    db.exec("INSERT INTO systems (id, name, role, description) VALUES ('erp', 'ERP', 'ERP', '')");
    const channel = db.prepare(
      `INSERT INTO channels (id, system_id, name, protocol, virtual_config, codec, correlation, behavior)
       VALUES (?, 'erp', 'c', ?, ?, '{}', '{}', '{}')`,
    );
    channel.run('unset', 'opcua', '{"port":48400}');
    channel.run('own', 'opcua', '{"port":48400,"path":"/UA/Own"}');
    channel.run('none', 'opcua', null);
    channel.run('other', 'rest', '{"port":80}');
    const run = db.prepare(
      `INSERT INTO runs (id, scenario_id, scenario_name, environment_id, environment_name, mode, status, started_at, snapshot)
       VALUES (?, 's', 'S', 'e', 'E', 'virtual', 'passed', ?, ?)`,
    );
    // Together, because each on its own waits for the disk.
    db.exec('BEGIN');
    for (let i = 0; i < 1500; i++) run.run(`r${i}`, i, JSON.stringify({ scenario: { id: 's' }, defs: {} }));
    db.exec('COMMIT');
    db.close();
    return file;
  };
  it('comes along with the first start, and only then', async () => {
    const from = old();
    const to = join(mkdtempSync(join(tmpdir(), 'new-')), 'inloop.db');
    expect(adoptOldDatabase(to, from)).toBe(true);
    expect(adoptOldDatabase(to, from)).toBe(false);
    expect(adoptOldDatabase(join(to, '..', 'other.db'), `${from}.missing`)).toBe(false);
    const storage = new Storage(to);
    expect(await storage.list('systems')).toMatchObject([{ id: 'erp' }]);
    // A default that changed with the name of the app must not move a server that others connect to.
    const db = new DatabaseSync(to, { readOnly: true });
    const configs = db.prepare('SELECT id, virtual_config AS c FROM channels ORDER BY id').all();
    db.close();
    expect(Object.fromEntries(configs.map((r) => [r.id, JSON.parse(String(r.c))]))).toEqual({
      none: null,
      other: { port: 80 },
      own: { port: 48400, path: '/UA/Own' },
      unset: { port: 48400, path: '/UA/Workbench' },
    });
    // The analysis of a run looks for its subject, whatever it was called then.
    const { run, snapshot } = await storage.run('r7');
    expect(run).toMatchObject({ kind: 'scenario', scenarioName: 'S' });
    expect((snapshot as RunSnapshot).subject).toMatchObject({ id: 's' });
    // No run may fall victim to a limit that version 1 did not have.
    expect((await storage.settings()).limits).toMatchObject({ keepRuns: 3500 });
    storage.close();
  });
});
