import type { Connection } from 'mysql2';
import mysql from 'mysql2/promise';
import type { Config, ProtocolAdapter } from '../../core/port.ts';
import { tlsOptions } from '../fields.ts';
import { mariadbManifest } from './manifest.ts';
import { type Binds, DbEndpoint, type Driver, numberOf, positional, untilAborted, wallTime } from './shared.ts';

class MariadbDriver implements Driver {
  private readonly pool: mysql.Pool;

  constructor(config: Config) {
    this.pool = mysql.createPool({
      host: String(config.host),
      port: Number(config.port),
      database: String(config.database),
      user: String(config.user),
      password: String(config.password ?? ''),
      connectionLimit: numberOf(config, 'poolSize', 8),
      connectTimeout: numberOf(config, 'connectTimeoutMs', 5000),
      supportBigNumbers: true,
      // As text, because a JavaScript date has no microseconds.
      dateStrings: true,
      typeCast: (field, next) => {
        if (field.type !== 'DATETIME' && field.type !== 'TIMESTAMP') return next();
        const text = next() as string | null;
        return text === null ? null : wallTime(text);
      },
      ...(config.tls ? { ssl: { ...tlsOptions(config), verifyIdentity: config.tlsVerify !== false } } : {}),
    });
  }
  async open() {
    (await this.pool.getConnection()).release();
  }
  async close() {
    await this.pool.end();
  }
  async batch(sql: string, list: Binds[], signal: AbortSignal) {
    const connection = await this.pool.getConnection();
    let broken = false;
    const cancel = () => {
      broken = true;
      connection.destroy();
    };
    if (signal.aborted) cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      await connection.beginTransaction();
      try {
        for (const b of list) await untilAborted(connection.execute(sql, positional(b) as string[]), signal);
        await connection.commit();
      } catch (e) {
        if (!broken) await connection.rollback().catch(cancel);
        throw e;
      }
    } catch (e) {
      throw signal.aborted ? signal.reason : e;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!broken) connection.release();
    }
  }
  async run(
    sql: string,
    binds: unknown[] | Record<string, unknown>,
    { maxRows, signal }: { maxRows: number; signal: AbortSignal },
  ) {
    const connection = await this.pool.getConnection();
    // The limit may have passed while waiting for a free connection.
    if (signal.aborted) {
      connection.release();
      throw signal.reason;
    }
    let broken = false;
    let giveUp: (e: unknown) => void = () => {};
    const cancel = () => {
      broken = true;
      connection.destroy();
      giveUp(signal.reason);
    };
    const lost = (e?: Error) => {
      broken = true;
      connection.destroy();
      giveUp(e ?? new Error('Connection lost'));
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const values = positional(binds) as string[];
      // The prepared protocol does not accept every DDL statement, so it is used only when there are values.
      const raw = connection.connection as unknown as Connection;
      const query = values.length > 0 ? raw.execute(sql, values) : raw.query(sql);
      const rows: Record<string, unknown>[] = [];
      let seen = 0;
      let affected = 0;
      // Rows are counted as they arrive and only the wanted ones are kept, however large the table is.
      await new Promise<void>((resolve, reject) => {
        giveUp = reject;
        query.on('result', (row: unknown) => {
          if (row !== null && typeof row === 'object' && 'affectedRows' in row && 'warningStatus' in row) {
            affected = Number(row.affectedRows);
            return;
          }
          seen++;
          if (rows.length < maxRows) rows.push(row as Record<string, unknown>);
        });
        query.on('error', reject);
        query.on('end', () => resolve());
        // A lost connection is reported here and not on the query.
        raw.once('error', lost);
        raw.once('end', lost);
      }).finally(() => {
        raw.removeListener('error', lost);
        raw.removeListener('end', lost);
      });
      return { rows, rowCount: seen || affected, truncated: maxRows > 0 && seen > maxRows };
    } catch (e) {
      throw signal.aborted ? signal.reason : e;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!broken) connection.release();
    }
  }
}

export const mariadbAdapter: ProtocolAdapter = {
  manifest: mariadbManifest,
  createClient: (config) => new DbEndpoint(new MariadbDriver(config)),
};
