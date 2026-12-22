import { afterEach, describe, expect, it } from 'vitest';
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
