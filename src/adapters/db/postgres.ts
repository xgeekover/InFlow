import { createHash } from 'node:crypto';
import pg from 'pg';
import type { Config, ProtocolAdapter } from '../../core/port.ts';
import { tlsOptions } from '../fields.ts';
import { postgresManifest } from './manifest.ts';
import { type Binds, DbEndpoint, type Driver, numberOf, positional, wallTime } from './shared.ts';

/**
 * Times keep their microseconds, which a JavaScript date does not have: a stream that asks for the
 * rows after the last one it knows would get that one again and again.
 */
const types = {
  getTypeParser: (oid: number, format?: 'text' | 'binary') => {
    if (format !== 'binary') {
      if (oid === pg.types.builtins.DATE) return (text: string) => text;
      if (oid === pg.types.builtins.TIMESTAMP) return wallTime;
      if (oid === pg.types.builtins.TIMESTAMPTZ) return instant;
    }
    return pg.types.getTypeParser(oid, format as 'text');
  },
};
function instant(text: string): string {
  const [, before, fraction = '', zone] = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)(\.\d+)?([+-].+)$/.exec(text) ?? [];
  if (!before || !zone) return text;
  const at = new Date(`${wallTime(before)}${zone.length === 3 ? `${zone}:00` : zone}`);
  if (Number.isNaN(at.getTime())) return text;
  return `${at.toISOString().slice(0, 19)}${fraction.length > 4 ? fraction : `.${fraction.slice(1).padEnd(3, '0')}`}Z`;
}

const statementName = (sql: string) => `fc${createHash('sha1').update(sql).digest('hex')}`;

class PostgresDriver implements Driver {
  private readonly pool: pg.Pool;

  constructor(config: Config) {
    this.pool = new pg.Pool({
      host: String(config.host),
      port: Number(config.port),
      database: String(config.database),
      user: String(config.user),
      password: String(config.password ?? ''),
      max: numberOf(config, 'poolSize', 8),
      connectionTimeoutMillis: numberOf(config, 'connectTimeoutMs', 5000),
      ...(config.tls ? { ssl: tlsOptions(config) } : {}),
      types,
    });
    // Without a listener an idle connection that drops would end the Worker.
    this.pool.on('error', () => {});
  }
  async open() {
    (await this.pool.connect()).release();
  }
  async close() {
    await this.pool.end();
  }
  async batch(sql: string, list: Binds[], signal: AbortSignal) {
    const client = await this.pool.connect();
    let broken = false;
    const cancel = () => {
      broken = true;
      client.release(true);
    };
    if (signal.aborted) cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      await client.query('BEGIN');
      try {
        // Queued without waiting for each answer; the named statement is parsed only once.
        await Promise.all(
          list.map((b) => client.query({ name: statementName(sql), text: sql, values: positional(b) })),
        );
        await client.query('COMMIT');
      } catch (e) {
        if (!broken) await client.query('ROLLBACK').catch(() => cancel());
        throw e;
      }
    } catch (e) {
      throw signal.aborted ? signal.reason : e;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!broken) client.release();
    }
  }
  async run(
    sql: string,
    binds: unknown[] | Record<string, unknown>,
    { maxRows, signal }: { maxRows: number; signal: AbortSignal },
  ) {
    const client = await this.pool.connect();
    // The limit may have passed while waiting for a free connection.
    if (signal.aborted) {
      client.release();
      throw signal.reason;
    }
    let broken = false;
    const cancel = () => {
      broken = true;
      client.release(true);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const rows: Record<string, unknown>[] = [];
      let seen = 0;
      // Rows are counted as they arrive and only the wanted ones are kept, however large the table is.
      const query = new pg.Query({ text: sql, values: positional(binds) });
      query.on('row', (row) => {
        seen++;
        if (rows.length < maxRows) rows.push(row);
      });
      const rowCount = await new Promise<number>((resolve, reject) => {
        query.on('end', (r) => resolve(r?.rowCount ?? seen));
        query.on('error', reject);
        client.query(query);
      });
      return { rows, rowCount, truncated: maxRows > 0 && seen > maxRows };
    } catch (e) {
      throw broken ? signal.reason : e;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!broken) client.release();
    }
  }
}

export const postgresAdapter: ProtocolAdapter = {
  manifest: postgresManifest,
  createClient: (config) => new DbEndpoint(new PostgresDriver(config)),
};
