import oracledb from 'oracledb';
import type { Config, ProtocolAdapter } from '../../core/port.ts';
import { oracleManifest } from './manifest.ts';
import { type Binds, DbEndpoint, type Driver, numberOf } from './shared.ts';

// Thin mode only: no Oracle Client and no native module, at the price of requiring 12.1 or later.
oracledb.fetchAsString = [oracledb.CLOB];
oracledb.fetchAsBuffer = [oracledb.BLOB];

class OracleDriver implements Driver {
  private readonly config: Config;
  private pool: oracledb.Pool | null = null;

  constructor(config: Config) {
    this.config = config;
  }
  async open() {
    const { config } = this;
    const seconds = Math.max(1, Math.ceil(numberOf(config, 'connectTimeoutMs', 5000) / 1000));
    this.pool = await oracledb.createPool({
      user: String(config.user),
      password: String(config.password ?? ''),
      connectString: `${config.host}:${config.port}/${config.service}`,
      poolMin: 0,
      poolMax: numberOf(config, 'poolSize', 8),
      connectTimeout: seconds,
      queueTimeout: 0,
    });
    // Creating a pool does not connect, so a wrong address would only show up later.
    await (await this.pool.getConnection()).close();
  }
  async close() {
    const pool = this.pool;
    this.pool = null;
    await pool?.close(0);
  }
  async batch(sql: string, list: Binds[], signal: AbortSignal) {
    const connection = await this.pool!.getConnection();
    const cancel = () => void connection.break().catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      await connection.executeMany(sql, list as oracledb.BindParameters[], { autoCommit: true });
    } catch (e) {
      await connection.rollback().catch(() => {});
      throw signal.aborted ? signal.reason : e;
    } finally {
      signal.removeEventListener('abort', cancel);
      await connection.close().catch(() => {});
    }
  }
  async run(
    sql: string,
    binds: unknown[] | Record<string, unknown>,
    { maxRows, signal }: { maxRows: number; signal: AbortSignal },
  ) {
    const connection = await this.pool!.getConnection();
    const cancel = () => void connection.break().catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      const r = await connection.execute<Record<string, unknown>>(sql, binds as oracledb.BindParameters, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        autoCommit: true,
        // One extra row tells whether there was more.
        maxRows: maxRows > 0 ? maxRows + 1 : 0,
      });
      const rows = r.rows ?? [];
      return {
        rows: rows.slice(0, maxRows),
        rowCount: r.rowsAffected ?? Math.min(rows.length, maxRows),
        truncated: maxRows > 0 && rows.length > maxRows,
      };
    } catch (e) {
      throw signal.aborted ? signal.reason : e;
    } finally {
      signal.removeEventListener('abort', cancel);
      await connection.close().catch(() => {});
    }
  }
}

export const oracleAdapter: ProtocolAdapter = {
  manifest: oracleManifest,
  createClient: (config) => new DbEndpoint(new OracleDriver(config)),
};
