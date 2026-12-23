import { Connection, Request, TYPES } from 'tedious';
import type { Config, ProtocolAdapter } from '../../core/port.ts';
import { mssqlManifest } from './manifest.ts';
import { type Binds, DbEndpoint, type Driver, numberOf, Pool, type QueryResult } from './shared.ts';

type Tracked = Connection & { ended?: boolean };

function typeFor(value: unknown) {
  if (typeof value === 'boolean') return TYPES.Bit;
  if (typeof value === 'number')
    return Number.isInteger(value) ? (Math.abs(value) <= 2147483647 ? TYPES.Int : TYPES.BigInt) : TYPES.Float;
  return TYPES.NVarChar;
}

function checkNamed(binds: Binds) {
  if (Array.isArray(binds) && binds.length > 0)
    throw new Error('SQL Server binds by name, so the payload must be a JSON object');
}
function bind(request: Request, binds: Binds) {
  checkNamed(binds);
  for (const [name, value] of Object.entries(binds))
    request.addParameter(
      name,
      typeFor(value),
      value !== null && typeof value === 'object' ? JSON.stringify(value) : value,
    );
}

/** Without a zone where the column has none, and with everything below the millisecond. */
function timeOf(value: Date & { nanosecondsDelta?: number }, type: string): string {
  if (type === 'Date') return value.toISOString().slice(0, 10);
  const delta = Math.round((value.nanosecondsDelta ?? 0) * 1e7);
  const more = delta > 0 ? String(delta).padStart(4, '0') : '';
  return `${value.toISOString().slice(0, -1)}${more}${type === 'DateTimeOffset' ? 'Z' : ''}`;
}

class MssqlDriver implements Driver {
  private readonly pool: Pool<Tracked>;

  constructor(config: Config) {
    this.pool = new Pool<Tracked>(
      numberOf(config, 'poolSize', 8),
      () =>
        new Promise((resolve, reject) => {
          // SNI does not allow an IP address, and "localhost" reaches the same server.
          const server = config.host === '127.0.0.1' ? 'localhost' : String(config.host);
          const connection: Tracked = new Connection({
            server,
            authentication: {
              type: 'default',
              options: { userName: String(config.user), password: String(config.password ?? '') },
            },
            options: {
              port: Number(config.port),
              database: String(config.database),
              encrypt: config.encrypt !== false,
              trustServerCertificate: config.tlsVerify === false,
              connectTimeout: numberOf(config, 'connectTimeoutMs', 5000),
              // Time limits belong to the step.
              requestTimeout: 0,
              useUTC: true,
            },
          });
          connection.on('error', () => {
            connection.ended = true;
          });
          connection.on('end', () => {
            connection.ended = true;
          });
          connection.connect((e) => (e ? reject(e) : resolve(connection)));
        }),
      (c) => c.close(),
    );
  }
  async open() {
    await this.pool.use(
      async () => {},
      (c) => !c.ended,
    );
  }
  async close() {
    this.pool.close();
  }
  batch(sql: string, list: Binds[], signal: AbortSignal): Promise<void> {
    return this.pool.use(
      async (c) => {
        const cancel = () => c.cancel();
        const step = (begin: (done: (e?: Error | null) => void) => void) =>
          new Promise<void>((resolve, reject) => {
            signal.throwIfAborted();
            begin((e) => (signal.aborted ? reject(signal.reason) : e ? reject(e) : resolve()));
          });
        signal.addEventListener('abort', cancel, { once: true });
        try {
          await step((done) => c.beginTransaction(done));
          try {
            for (const binds of list)
              await step((done) => {
                const request = new Request(sql, done);
                bind(request, binds);
                c.execSql(request);
              });
            await step((done) => c.commitTransaction(done));
          } catch (e) {
            // The server rolls back by itself after some errors, and says so when it is asked again.
            await new Promise<void>((resolve) => c.rollbackTransaction(() => resolve()));
            throw e;
          }
        } finally {
          signal.removeEventListener('abort', cancel);
        }
      },
      (c) => !c.ended,
    );
  }
  run(
    sql: string,
    binds: unknown[] | Record<string, unknown>,
    { maxRows, signal }: { maxRows: number; signal: AbortSignal },
  ): Promise<QueryResult> {
    checkNamed(binds);
    return this.pool.use(
      (c) =>
        new Promise((resolve, reject) => {
          signal.throwIfAborted();
          const rows: Record<string, unknown>[] = [];
          let seen = 0;
          const request = new Request(sql, (e, count) => {
            signal.removeEventListener('abort', cancel);
            if (signal.aborted) reject(signal.reason);
            else if (e) reject(e);
            else resolve({ rows, rowCount: seen || (count ?? 0), truncated: maxRows > 0 && seen > maxRows });
          });
          const cancel = () => c.cancel();
          signal.addEventListener('abort', cancel, { once: true });
          bind(request, binds);
          request.on('row', (columns: { metadata: { colName: string; type: { name: string } }; value: unknown }[]) => {
            seen++;
            if (rows.length < maxRows)
              rows.push(
                Object.fromEntries(
                  columns.map(({ metadata, value }) => [
                    metadata.colName,
                    value instanceof Date ? timeOf(value, metadata.type.name) : value,
                  ]),
                ),
              );
          });
          c.execSql(request);
        }),
      (c) => !c.ended,
    );
  }
}

export const mssqlAdapter: ProtocolAdapter = {
  manifest: mssqlManifest,
  createClient: (config) => new DbEndpoint(new MssqlDriver(config)),
};
