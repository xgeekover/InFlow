import pg from 'pg';
import type { Config, ProtocolAdapter } from '../../core/port.ts';
import { tlsOptions } from '../fields.ts';
import { postgresManifest } from './manifest.ts';
import { DbEndpoint, type Driver, numberOf, positional } from './shared.ts';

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
