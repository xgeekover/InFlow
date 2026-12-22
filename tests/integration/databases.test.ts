import { afterEach, describe, expect, it } from 'vitest';
import { mariadbAdapter } from '../../src/adapters/db/mariadb.ts';
import { mssqlAdapter } from '../../src/adapters/db/mssql.ts';
import { postgresAdapter } from '../../src/adapters/db/postgres.ts';
import type { Config } from '../../src/core/port.ts';
import { HOST, request, within, workerPool } from '../helpers/worker-pool.ts';

const secret = { $secret: 'pw' };
const table = `wb_${Date.now().toString(36)}`;
interface Db {
  protocol: string;
  config: Record<string, unknown>;
  ddl: string;
  insert: string;
  binds: (id: number, name: string, qty: number) => unknown;
  select: string;
  one: (id: number) => unknown;
  slow: string;
}
const DBS: Db[] = [
  {
    protocol: 'postgresql',
    config: { database: 'flowcraft', user: 'postgres' },
    ddl: `CREATE TABLE ${table} (id int primary key, name text, qty numeric(10,2), at timestamptz default now())`,
    insert: `INSERT INTO ${table} (id, name, qty) VALUES ($1, $2, $3)`,
    binds: (...v) => v,
    select: `SELECT id, name, qty, at FROM ${table} WHERE id = $1`,
    one: (id) => [id],
    slow: 'SELECT pg_sleep(20)',
  },
  {
    protocol: 'mariadb',
    config: { database: 'flowcraft', user: 'root' },
    ddl: `CREATE TABLE ${table} (id int primary key, name varchar(50), qty decimal(10,2), at datetime default now())`,
    insert: `INSERT INTO ${table} (id, name, qty) VALUES (?, ?, ?)`,
    binds: (...v) => v,
    select: `SELECT id, name, qty, at FROM ${table} WHERE id = ?`,
    one: (id) => [id],
    slow: 'SELECT SLEEP(20)',
  },
  {
    protocol: 'mssql',
    config: { database: 'master', user: 'sa', tlsVerify: false },
    ddl: `CREATE TABLE ${table} (id int primary key, name nvarchar(50), qty decimal(10,2), at datetime2 default sysutcdatetime())`,
    insert: `INSERT INTO ${table} (id, name, qty) VALUES (@id, @name, @qty)`,
    binds: (id, name, qty) => ({ id, name, qty }),
    select: `SELECT id, name, qty, at FROM ${table} WHERE id = @id`,
    one: (id) => ({ id }),
    slow: "WAITFOR DELAY '00:00:20'",
  },
  {
    protocol: 'oracle',
    config: { service: 'FREEPDB1', user: 'system' },
    ddl: `CREATE TABLE ${table} ("id" number primary key, "name" varchar2(50 char), "qty" number(10,2), "at" timestamp default systimestamp)`,
    insert: `INSERT INTO ${table} ("id", "name", "qty") VALUES (:id, :name, :qty)`,
    binds: (id, name, qty) => ({ id, name, qty }),
    select: `SELECT * FROM ${table} WHERE "id" = :id`,
    one: (id) => ({ id }), // DBMS_SESSION.SLEEP ignores a break request, so a query that really works is used here.
    slow: 'SELECT COUNT(*) FROM all_objects a, all_objects b, all_objects c',
  },
];

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
});

describe.each(DBS)('$protocol on a real server', (db) => {
  const open = async (config = {}) => {
    const p = workerPool();
    close = () => p.pool.closeAll();
    return p.open({
      protocol: db.protocol,
      realConfig: { host: HOST, password: secret, ...db.config, ...config } as never,
    });
  };
  it('writes, reads back and limits rows', async () => {
    const e = await open();
    try {
      await e.execute(request('execute', { address: db.ddl }), within());
      const inserted = await e.execute(
        request('execute', { address: db.insert, payload: db.binds(1, "조립라인 'A'", 12.5) }),
        within(),
      );
      expect((inserted.payload as { rowCount: number }).rowCount).toBe(1);
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          e.execute(request('execute', { address: db.insert, payload: db.binds(i + 2, `n${i}`, i) }), within()),
        ),
      );
      const found = await e.execute(request('query', { address: db.select, payload: db.one(1) }), within());
      const { rows } = found.payload as { rows: Record<string, unknown>[] };
      expect(rows[0]).toMatchObject({ id: 1, name: "조립라인 'A'" });
      expect(Number(rows[0]!.qty)).toBe(12.5);
      expect(Number.isNaN(Date.parse(String(rows[0]!.at)))).toBe(false);
      const some = await e.execute(
        request('query', { address: `SELECT * FROM ${table}`, params: { maxRows: 5 } }),
        within(),
      );
      expect(some.payload).toMatchObject({ truncated: true });
      expect((some.payload as { rows: unknown[] }).rows).toHaveLength(5);
    } finally {
      await e.execute(request('execute', { address: `DROP TABLE ${table}` }), within());
    }
  });
  it('gives up on a slow statement and stays usable', async () => {
    const e = await open({ poolSize: 1 });
    const t0 = performance.now();
    await expect(e.execute(request('execute', { address: db.slow }), within(400))).rejects.toThrow();
    expect(performance.now() - t0).toBeLessThan(3000);
    const ping = db.protocol === 'oracle' ? 'SELECT 1 AS "x" FROM dual' : 'SELECT 1 AS x';
    expect((await e.execute(request('query', { address: ping }), within())).payload).toMatchObject({
      rows: [{ x: 1 }],
    });
  });
  it('reports a wrong password without repeating it', async () => {
    const error = await open({ password: { $secret: 'other' } }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain('wrong-password');
  });
  it('reports SQL errors', async () => {
    const e = await open();
    await expect(e.execute(request('query', { address: 'SELECT * FROM no_such_table_x' }), within())).rejects.toThrow(
      /no_such_table_x|not exist|Invalid object/i,
    );
  });
});

describe.each([
  {
    adapter: postgresAdapter,
    config: { port: 5432, database: 'flowcraft', user: 'postgres' },
    types: ['timestamptz', 'timestamp'],
    now: "'2026-01-01 00:00:00.123456+00'",
    after: (t: string) => `SELECT id, at FROM ${t} WHERE at > $1`,
    insert: (t: string) => `INSERT INTO ${t} (id) VALUES ($1)`,
    named: false,
  },
  {
    adapter: mariadbAdapter,
    config: { port: 3306, database: 'flowcraft', user: 'root' },
    types: ['datetime(6)'],
    now: "'2026-01-01 00:00:00.123456'",
    after: (t: string) => `SELECT id, at FROM ${t} WHERE at > ?`,
    insert: (t: string) => `INSERT INTO ${t} (id) VALUES (?)`,
    named: false,
  },
  {
    adapter: mssqlAdapter,
    config: { port: 1433, database: 'master', user: 'sa', encrypt: true, tlsVerify: false },
    types: ['datetime2', 'datetimeoffset', 'datetime'],
    now: "'2026-01-01 00:00:00.123'",
    after: (t: string) => `SELECT id, at FROM ${t} WHERE at > @cursor`,
    insert: (t: string) => `INSERT INTO ${t} (id) VALUES (@id)`,
    named: true,
  },
])('$adapter.manifest.label as part of a stream', (db) => {
  const name = `s_${Date.now().toString(36)}`;
  const within = () => AbortSignal.timeout(15_000);
  const op = (operation: string, address: string, payload: unknown) => ({
    operation,
    address,
    params: {},
    headers: {},
    payload,
  });
  const binds = (key: string, v: unknown) => (db.named ? { [key]: v } : [v]);
  const open = async () => {
    const e = db.adapter.createClient({ host: HOST, password: 'wb_test_Pw1', ...db.config } as Config, {
      receive: async () => undefined,
      lost: () => {},
      dataDir: '',
    });
    await e.open();
    return e;
  };

  it.each(db.types)('asks for what is after a %s without getting it again', async (type) => {
    const e = await open();
    const t = `${name}_${type.replace(/\W/g, '')}`;
    // SQL Server has seven digits, which literals cannot give to every type.
    const at = type === 'datetime2' ? "'2026-01-01 00:00:00.1234567'" : db.now;
    await e.execute(op('execute', `CREATE TABLE ${t} (id int primary key, at ${type})`, null), within());
    try {
      await e.execute(op('execute', `INSERT INTO ${t} VALUES (1, ${at})`, null), within());
      const read = async (cursor: string) =>
        (
          (await e.execute(op('query', db.after(t), binds('cursor', cursor)), within())).payload as {
            rows: { at: string }[];
          }
        ).rows;
      const [row] = await read('2000-01-01');
      expect(row!.at).toMatch(/^2026-01-01T00:00:00\.123/);
      expect(await read(row!.at)).toEqual([]);
    } finally {
      await e.execute(op('execute', `DROP TABLE ${t}`, null), within());
      await e.close();
    }
  });
  it('says for each statement of a batch whether it was committed', async () => {
    const e = await open();
    const t = `${name}_b`;
    await e.execute(op('execute', `CREATE TABLE ${t} (id int primary key)`, null), within());
    try {
      const results = await e.executeBatch!(
        [
          op('execute', db.insert(t), binds('id', 1)),
          op('execute', db.insert(`${t}_missing`), binds('id', 1)),
          op('execute', db.insert(t), binds('id', 2)),
        ],
        within(),
      );
      expect(results.map((r) => r instanceof Error)).toEqual([false, true, false]);
      expect((await e.execute(op('query', `SELECT id FROM ${t}`, null), within())).payload).toMatchObject({
        rowCount: 2,
      });
    } finally {
      await e.execute(op('execute', `DROP TABLE ${t}`, null), within());
      await e.close();
    }
  });
});
