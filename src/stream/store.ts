import { randomUUID } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

export interface InboxRow {
  id: number;
  ts: number;
  operation: string;
  address: string;
  headers: string;
  payload: Uint8Array | string | null;
}
export interface DeadLetter {
  id: number;
  ts: number;
  nodeId: string;
  error: string;
  attempts: number;
  status: 'dead' | 'retry' | 'busy';
  origin: string;
  event: string;
}

/**
 * The file of one stream: events that cannot be asked for again, positions, and what could not be
 * delivered. Each stream has its own, so a busy one never holds up another or the app.
 */
export class StreamStore {
  private readonly db: DatabaseSync;
  private readonly insertInbox: StatementSync;
  private readonly readInbox: StatementSync;
  private readonly insertDead: StatementSync;
  private readonly insertSeen: StatementSync;
  private readonly setPosition: StatementSync;

  constructor(file: string, readOnly = false) {
    this.db = new DatabaseSync(file, { readOnly });
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (!readOnly) {
      // FULL: a sender that was told its event is safe must not lose it when the power fails.
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA auto_vacuum = INCREMENTAL;');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS inbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, operation TEXT NOT NULL, address TEXT NOT NULL,
          headers TEXT NOT NULL, payload BLOB);
        CREATE INDEX IF NOT EXISTS inbox_ts ON inbox (ts);
        CREATE TABLE IF NOT EXISTS positions (partition TEXT PRIMARY KEY, position TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS dead (
          id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, node_id TEXT NOT NULL, error TEXT NOT NULL,
          attempts INTEGER NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL, event TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS dead_status ON dead (status, id);
        CREATE TABLE IF NOT EXISTS seen (node_id TEXT NOT NULL, key TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (node_id, key)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS seen_seq ON seen (node_id, seq);
      `);
    }
    this.insertInbox = this.db.prepare(
      'INSERT INTO inbox (ts, operation, address, headers, payload) VALUES (?, ?, ?, ?, ?)',
    );
    this.readInbox = this.db.prepare(
      'SELECT id, ts, operation, address, headers, payload FROM inbox WHERE id > ? ORDER BY id LIMIT ?',
    );
    this.insertDead = this.db.prepare(
      "INSERT INTO dead (ts, node_id, error, attempts, status, origin, event) VALUES (?, ?, ?, ?, 'dead', ?, ?)",
    );
    this.insertSeen = this.db.prepare('INSERT OR REPLACE INTO seen (node_id, key, seq) VALUES (?, ?, ?)');
    this.setPosition = this.db.prepare('INSERT OR REPLACE INTO positions (partition, position) VALUES (?, ?)');
  }
  close() {
    this.db.close();
  }
  private transaction(work: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  private number(sql: string, ...args: (string | number)[]): number {
    return Number((this.db.prepare(sql).get(...args) as { n: number | null } | undefined)?.n ?? 0);
  }

  // ---- inbox -------------------------------------------------------------------------------

  receive(rows: Omit<InboxRow, 'id'>[]): void {
    this.transaction(() => {
      for (const r of rows) this.insertInbox.run(r.ts, r.operation, r.address, r.headers, r.payload);
    });
  }
  next(after: number, limit: number): InboxRow[] {
    return this.readInbox.all(after, limit) as unknown as InboxRow[];
  }
  waiting(after: number): number {
    return this.number('SELECT COUNT(*) AS n FROM inbox WHERE id > ?', after);
  }
  /** Another one each time somebody goes back in time, so what is done again counts as new. */
  epoch(renew: boolean): string {
    if (renew) this.savePositions({ epoch: randomUUID() });
    return this.position('epoch') ?? '';
  }
  /** The last event before a moment, which is where reading has to begin to get everything after it. */
  before(ts: number): number {
    const first = this.number('SELECT MIN(id) AS n FROM inbox WHERE ts >= ?', ts);
    return first > 0 ? first - 1 : this.number('SELECT MAX(id) AS n FROM inbox');
  }
  /** Removes processed events that are older than `ts`, a bounded number at a time. */
  forget(processed: number, ts: number): number {
    const { changes } = this.db
      .prepare('DELETE FROM inbox WHERE id IN (SELECT id FROM inbox WHERE id <= ? AND ts < ? ORDER BY id LIMIT 5000)')
      .run(processed, ts);
    if (Number(changes) > 0) this.db.exec('PRAGMA incremental_vacuum(500)');
    return Number(changes);
  }

  // ---- positions ---------------------------------------------------------------------------

  /** A name for this copy of the stream. Another computer with the same stream has another one. */
  installation(): string {
    this.db
      .prepare("INSERT OR IGNORE INTO positions (partition, position) VALUES ('installation', ?)")
      .run(randomUUID());
    return this.position('installation')!;
  }
  /**
   * How this stream introduces itself to brokers. One that ran before the app was renamed keeps
   * the old name: a new one would lose its place there, and events with it.
   */
  brokerName(): string {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO positions (partition, position)
         SELECT 'broker-name', CASE WHEN EXISTS (SELECT 1 FROM positions WHERE partition = 'installation')
           THEN 'flowcraft' ELSE 'inflow' END`,
      )
      .run();
    return this.position('broker-name')!;
  }
  position(partition: string): string | null {
    const row = this.db.prepare('SELECT position FROM positions WHERE partition = ?').get(partition);
    return (row as { position: string } | undefined)?.position ?? null;
  }
  savePositions(positions: Record<string, string>): void {
    this.transaction(() => {
      for (const [partition, position] of Object.entries(positions)) this.setPosition.run(partition, position);
    });
  }

  // ---- keys that were seen -----------------------------------------------------------------

  /** The latest keys of a step, oldest first. */
  seen(nodeId: string, limit: number): { key: string; seq: number }[] {
    const rows = this.db
      .prepare('SELECT key, seq FROM seen WHERE node_id = ? ORDER BY seq DESC LIMIT ?')
      .all(nodeId, limit) as { key: string; seq: number }[];
    return rows.reverse();
  }
  forgetSeen(): void {
    this.db.exec('DELETE FROM seen');
  }
  saveSeen(items: { nodeId: string; key: string; seq: number }[], keep: Map<string, number>): void {
    this.transaction(() => {
      for (const i of items) this.insertSeen.run(i.nodeId, i.key, i.seq);
      for (const [nodeId, oldest] of keep)
        this.db.prepare('DELETE FROM seen WHERE node_id = ? AND seq < ?').run(nodeId, oldest);
    });
  }

  // ---- dead letters ------------------------------------------------------------------------

  bury(d: Pick<DeadLetter, 'nodeId' | 'error' | 'attempts' | 'origin' | 'event'>): void {
    this.insertDead.run(Date.now(), d.nodeId, d.error, d.attempts, d.origin, d.event);
  }
  /** The step and the event are those of the latest failure, so the next attempt begins right there. */
  buryAgain(id: number, d: Pick<DeadLetter, 'error' | 'attempts'> & Partial<Pick<DeadLetter, 'nodeId' | 'event'>>) {
    this.db
      .prepare(
        `UPDATE dead SET status = 'dead', error = ?, attempts = attempts + ?, ts = ?,
           node_id = COALESCE(?, node_id), event = COALESCE(?, event) WHERE id = ?`,
      )
      .run(d.error, d.attempts, Date.now(), d.nodeId ?? null, d.event ?? null, id);
  }
  resolveDead(id: number): void {
    this.db.prepare('DELETE FROM dead WHERE id = ?').run(id);
  }
  deadCount(): number {
    return this.number('SELECT COUNT(*) AS n FROM dead');
  }
  /** Dead letters that somebody asked to try again. */
  takeRetries(limit: number): DeadLetter[] {
    if (this.number("SELECT EXISTS (SELECT 1 FROM dead WHERE status = 'retry') AS n") === 0) return [];
    return this.db
      .prepare(
        `UPDATE dead SET status = 'busy' WHERE id IN (SELECT id FROM dead WHERE status = 'retry' ORDER BY id LIMIT ?)
         RETURNING id, ts, node_id AS nodeId, error, attempts, status, origin, event`,
      )
      .all(limit) as unknown as DeadLetter[];
  }
  /** What was being tried when the stream stopped is tried again. */
  releaseRetries(): void {
    this.db.exec("UPDATE dead SET status = 'retry' WHERE status = 'busy'");
  }
  /** `null` stands for all of them. */
  requestRetry(ids: number[] | null): number {
    return this.change("UPDATE dead SET status = 'retry' WHERE status = 'dead'", ids);
  }
  removeDead(ids: number[] | null): number {
    return this.change("DELETE FROM dead WHERE status <> 'busy'", ids);
  }
  private change(sql: string, ids: number[] | null): number {
    const statement = this.db.prepare(ids ? `${sql} AND id IN (SELECT value FROM json_each(?))` : sql);
    return Number((ids ? statement.run(JSON.stringify(ids)) : statement.run()).changes);
  }
  dead(limit: number, offset: number, text: string): { total: number; items: DeadLetter[] } {
    const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
    const where = `(event LIKE ? ESCAPE '\\' OR error LIKE ? ESCAPE '\\')`;
    return {
      total: this.number(`SELECT COUNT(*) AS n FROM dead WHERE ${where}`, like, like),
      items: this.db
        .prepare(
          `SELECT id, ts, node_id AS nodeId, error, attempts, status, origin, event FROM dead
           WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
        )
        .all(like, like, limit, offset) as unknown as DeadLetter[],
    };
  }
}
