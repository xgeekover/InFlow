import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { and, asc, count, desc, eq, inArray, ne, or, type SQL, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { RunQuery, StepQuery, StepRow, TraceQuery, TraceRow } from '../../shared/ipc.ts';
import {
  ENTITIES,
  type EntityKind,
  type EntityOf,
  type RunKind,
  type RunRecord,
  type RunStatus,
  type RunSummary,
  type StepResult,
  type TraceMessage,
} from '../../shared/model.ts';
import { AppError } from '../../shared/rpc.ts';
import { type Orm, openDatabase } from './database.ts';
import * as t from './schema.ts';

const MAX_PAYLOAD = 256 * 1024;
const TABLES = {
  systems: t.systems,
  channels: t.channels,
  schemas: t.messageSchemas,
  interfaces: t.interfaces,
  mappings: t.mappings,
  environments: t.environments,
  scenarios: t.scenarios,
  workflows: t.workflows,
  pipelines: t.pipelines,
  lines: t.lines,
  loadTests: t.loadTests,
} as const;
const DOCUMENTS: EntityKind[] = ['workflows', 'pipelines', 'lines', 'loadTests'];

function toRow(kind: EntityKind, entity: Record<string, unknown>): Record<string, unknown> {
  if (DOCUMENTS.includes(kind)) {
    const { id, name, ...definition } = entity;
    return { id, name, definition };
  }
  if (kind === 'schemas') {
    const { id, name, format, ...definition } = entity;
    return { id, name, format, definition };
  }
  if (kind === 'interfaces') {
    const { id, name, sourceSystemId, targetSystemId, channelId, requestSchemaId, responseSchemaId, ...definition } =
      entity;
    return { id, name, sourceSystemId, targetSystemId, channelId, requestSchemaId, responseSchemaId, definition };
  }
  return entity;
}
function fromRow(row: Record<string, unknown>): Record<string, unknown> {
  const { definition, ...rest } = row;
  return definition && typeof definition === 'object' ? { ...rest, ...definition } : rest;
}

/** SQLite's own LIKE wildcards in user text are matched literally. */
const contains = (column: SQLiteColumn, text: string) =>
  sql`${column} LIKE ${`%${text.replace(/[\\%_]/g, '\\$&')}%`} ESCAPE '\\'`;

/** One message that cannot be written as JSON must not cost the whole batch. */
function jsonOf(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch (e) {
    return JSON.stringify(`(not stored: ${(e as Error).message})`);
  }
}

export interface RunCount {
  kind: RunKind;
  id: string;
  name: string;
  startedAt: number;
  running: number;
  waiting: number;
  passed: number;
  failed: number;
}

export class Storage {
  private readonly db: DatabaseSync;
  private readonly orm: Orm;
  private readonly insertTrace: StatementSync;
  private readonly insertStep: StatementSync;
  private readonly upsertState: StatementSync;
  private readonly insertRun: StatementSync;

  constructor(file: string) {
    const { db, orm } = openDatabase(file);
    this.db = db;
    this.orm = orm;
    this.insertTrace = db.prepare(
      `INSERT INTO trace_messages (run_id, correlation_id, system_id, channel_id, protocol, side, direction, phase, operation, address, status, headers, payload, size, ts, duration_ms, error, faults)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insertStep = db.prepare(
      `INSERT INTO step_results (run_id, node_id, kind, label, iteration, status, started_at, duration_ms, attempts, correlation_id, message, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insertRun = db.prepare(
      `INSERT OR IGNORE INTO runs (id, kind, origin, scenario_id, scenario_name, environment_id, environment_name, mode, status, started_at, snapshot)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.upsertState = db.prepare('INSERT OR REPLACE INTO run_state (run_id, key, value) VALUES (?, ?, ?)');
  }
  close() {
    this.db.close();
  }

  // ---- definitions -------------------------------------------------------------------------

  async list<K extends EntityKind>(kind: K): Promise<EntityOf<K>[]> {
    const table = TABLES[kind];
    const rows = (await this.orm.select().from(table).orderBy(asc(table.name))) as Record<string, unknown>[];
    return rows.map((r) => ENTITIES[kind].parse(fromRow(r)) as EntityOf<K>);
  }
  async save<K extends EntityKind>(kind: K, input: EntityOf<K>): Promise<EntityOf<K>> {
    const entity = ENTITIES[kind].parse(input) as EntityOf<K>;
    const row = toRow(kind, entity as Record<string, unknown>);
    const { id: _id, ...changes } = row;
    try {
      await this.orm
        .insert(TABLES[kind])
        .values(row as never)
        .onConflictDoUpdate({ target: TABLES[kind].id, set: changes as never });
    } catch (e) {
      const text = `${(e as Error).message} ${((e as Error).cause as Error | undefined)?.message ?? ''}`;
      if (/FOREIGN KEY/i.test(text)) throw new AppError('missingRef', 'Something this item refers to does not exist');
      throw e;
    }
    return entity;
  }
  async remove(kind: EntityKind, id: string): Promise<void> {
    await this.orm.delete(TABLES[kind]).where(eq(TABLES[kind].id, id));
  }

  // ---- secrets and settings ----------------------------------------------------------------

  async saveSecret(id: string, label: string, ciphertext: string): Promise<void> {
    await this.orm
      .insert(t.secrets)
      .values({ id, label, ciphertext })
      .onConflictDoUpdate({ target: t.secrets.id, set: { label, ciphertext } });
  }
  async secretsOf(ids: string[]): Promise<{ id: string; ciphertext: string }[]> {
    if (ids.length === 0) return [];
    return this.orm
      .select({ id: t.secrets.id, ciphertext: t.secrets.ciphertext })
      .from(t.secrets)
      .where(inArray(t.secrets.id, ids));
  }
  async secretIds(): Promise<string[]> {
    return (await this.orm.select({ id: t.secrets.id }).from(t.secrets)).map((r) => r.id);
  }
  async removeSecret(id: string): Promise<void> {
    await this.orm.delete(t.secrets).where(eq(t.secrets.id, id));
  }
  async settings(): Promise<Record<string, unknown>> {
    return Object.fromEntries((await this.orm.select().from(t.settings)).map((r) => [r.key, r.value]));
  }
  async setSetting(key: string, value: unknown): Promise<void> {
    await this.orm
      .insert(t.settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: t.settings.key, set: { value } });
  }

  // ---- runs --------------------------------------------------------------------------------

  async createRun(run: RunRecord, snapshot: unknown): Promise<void> {
    await this.orm.insert(t.runs).values({ ...run, snapshot });
  }
  saveSnapshot(id: string, data: unknown): void {
    this.db.prepare('INSERT OR IGNORE INTO snapshots (id, data) VALUES (?, ?)').run(id, JSON.stringify(data));
  }
  /**
   * Many runs with their first state in one transaction. Gives back the IDs that were new: asking
   * twice for the same run does not start it twice. Refuses runs whose definitions are not there.
   */
  createRuns(items: { run: RunRecord; snapshotId: string; state: Uint8Array }[]): string[] {
    const created: string[] = [];
    this.db.exec('BEGIN');
    try {
      const known = this.db.prepare('SELECT 1 FROM snapshots WHERE id = ?');
      for (const id of new Set(items.map((i) => i.snapshotId)))
        if (!known.get(id)) throw new AppError('noSnapshot', 'The definitions of the run are not saved');
      for (const { run: r, snapshotId, state } of items) {
        const { changes } = this.insertRun.run(
          r.id,
          r.kind,
          r.origin,
          r.scenarioId,
          r.scenarioName,
          r.environmentId,
          r.environmentName,
          r.mode,
          r.status,
          r.startedAt,
          JSON.stringify({ $ref: snapshotId }),
        );
        if (changes === 0) continue;
        created.push(r.id);
        this.upsertState.run(r.id, '@start', state);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return created;
  }
  private resolved(snapshot: unknown): unknown {
    const ref = (snapshot as { $ref?: string } | null)?.$ref;
    if (ref === undefined) {
      // Version 1 knew only scenarios and called them that.
      const { scenario, ...rest } = (snapshot ?? {}) as { scenario?: unknown };
      return scenario === undefined ? snapshot : { ...rest, subject: scenario };
    }
    const row = this.db.prepare('SELECT data FROM snapshots WHERE id = ?').get(ref) as { data: string } | undefined;
    if (!row) throw new AppError('notFound', 'The definitions of this run do not exist any more');
    return JSON.parse(row.data);
  }
  async finishRun(id: string, status: RunStatus, finishedAt: number, summary: RunSummary | null): Promise<void> {
    await this.orm.update(t.runs).set({ status, finishedAt, summary }).where(eq(t.runs.id, id));
  }
  /** Runs left behind by a crash can never finish on their own, except workflows, which have a saved state. */
  async abortStaleRuns(): Promise<void> {
    await this.orm
      .update(t.runs)
      .set({ status: 'aborted', finishedAt: Date.now() })
      .where(and(inArray(t.runs.status, ['running', 'queued']), ne(t.runs.kind, 'workflow')));
  }
  async setRunStatus(id: string, status: RunStatus): Promise<void> {
    await this.orm.update(t.runs).set({ status, finishedAt: null }).where(eq(t.runs.id, id));
  }
  async unfinished(kind: RunKind): Promise<{ run: RunRecord; snapshot: unknown }[]> {
    const rows = await this.orm
      .select()
      .from(t.runs)
      .where(and(eq(t.runs.kind, kind), inArray(t.runs.status, ['running', 'queued'])))
      .orderBy(asc(t.runs.startedAt));
    return rows.map(({ snapshot, ...run }) => {
      try {
        return { run: run as RunRecord, snapshot: this.resolved(snapshot) };
      } catch {
        // One run without its definitions must not keep the others from going on.
        return { run: run as RunRecord, snapshot: null };
      }
    });
  }
  /** Old finished runs of one kind, beyond the number that is kept. */
  prune(kind: RunKind, keep: number, liveSnapshots: string[] = []): number {
    const removed = Number(
      this.db
        .prepare(
          `DELETE FROM runs WHERE id IN (
             SELECT id FROM runs WHERE kind = ? AND status NOT IN ('running', 'queued') ORDER BY started_at DESC LIMIT -1 OFFSET ?)`,
        )
        .run(kind, keep).changes,
    );
    if (removed > 0)
      this.db
        .prepare(
          `DELETE FROM snapshots
           WHERE id NOT IN (SELECT json_extract(snapshot, '$."$ref"') FROM runs WHERE snapshot LIKE '{"$ref"%')
             AND id NOT IN (SELECT value FROM json_each(?))`,
        )
        .run(JSON.stringify(liveSnapshots));
    return removed;
  }

  // ---- workflow state ----------------------------------------------------------------------

  saveState(items: { runId: string; key: string; value: Uint8Array }[]): void {
    this.db.exec('BEGIN');
    try {
      for (const i of items) this.upsertState.run(i.runId, i.key, i.value);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  state(runId: string): { key: string; value: Uint8Array }[] {
    return this.db.prepare('SELECT key, value FROM run_state WHERE run_id = ?').all(runId) as never;
  }
  dropState(runId: string, keepOutcome = false): void {
    this.db.prepare(`DELETE FROM run_state WHERE run_id = ?${keepOutcome ? " AND key <> '@outcome'" : ''}`).run(runId);
  }

  // ---- measurements ------------------------------------------------------------------------

  addMetrics(items: { subject: string; ts: number; data: unknown }[]): void {
    this.db.exec('BEGIN');
    try {
      const insert = this.db.prepare('INSERT OR REPLACE INTO metrics (subject, ts, data) VALUES (?, ?, ?)');
      for (const i of items) insert.run(i.subject, i.ts, jsonOf(i.data));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  metrics(subject: string, since: number): { ts: number; data: unknown }[] {
    const rows = this.db
      .prepare('SELECT ts, data FROM metrics WHERE subject = ? AND ts >= ? ORDER BY ts LIMIT 20000')
      .all(subject, since) as { ts: number; data: string }[];
    return rows.map((r) => ({ ts: r.ts, data: JSON.parse(r.data) }));
  }
  dropMetrics(before: number): void {
    this.db.prepare('DELETE FROM metrics WHERE ts < ?').run(before);
  }
  async runs(q: RunQuery): Promise<{ total: number; items: RunRecord[] }> {
    const { snapshot: _snapshot, ...columns } = getColumns();
    const where = and(
      q.kind ? eq(t.runs.kind, q.kind) : undefined,
      q.subjectId ? eq(t.runs.scenarioId, q.subjectId) : undefined,
      q.origin ? eq(t.runs.origin, q.origin) : undefined,
      q.status ? eq(t.runs.status, q.status) : undefined,
    );
    const items = (await this.orm
      .select(columns)
      .from(t.runs)
      .where(where)
      .orderBy(desc(t.runs.startedAt))
      .limit(q.limit)
      .offset(q.offset)) as RunRecord[];
    const [total] = await this.orm.select({ n: count() }).from(t.runs).where(where);
    return { total: total!.n, items };
  }
  /** How the runs of a period went, by what they carried out. Those that are going on count in any case. */
  runCounts(since: number): RunCount[] {
    return this.db
      .prepare(
        // The name comes from the newest run: with MAX, SQLite takes the other columns from that row.
        `SELECT kind, scenario_id AS id, scenario_name AS name, MAX(started_at) AS startedAt,
                SUM(status = 'running') AS running, SUM(status = 'queued') AS waiting,
                SUM(status = 'passed') AS passed, SUM(status IN ('failed', 'aborted')) AS failed
         FROM runs WHERE started_at >= ? OR status IN ('running', 'queued')
         GROUP BY kind, scenario_id`,
      )
      .all(since) as never;
  }
  async run(id: string): Promise<{ run: RunRecord; snapshot: unknown }> {
    const [row] = await this.orm.select().from(t.runs).where(eq(t.runs.id, id));
    if (!row) throw new AppError('notFound', 'The run does not exist');
    const { snapshot, ...run } = row;
    return { run: run as RunRecord, snapshot: this.resolved(snapshot) };
  }
  async removeRun(id: string): Promise<void> {
    await this.orm.delete(t.runs).where(and(eq(t.runs.id, id), ne(t.runs.status, 'running')));
  }

  /** The hot path: one transaction and prepared statements for a whole batch. */
  append(runId: string, traces: TraceMessage[], steps: StepResult[]): void {
    this.db.exec('BEGIN');
    try {
      for (const m of traces) {
        const text = jsonOf(m.payload);
        // A cut payload is stored as a JSON string, so reading it back never fails.
        const payload =
          text.length > MAX_PAYLOAD ? JSON.stringify(`${text.slice(0, MAX_PAYLOAD)}… (${text.length})`) : text;
        this.insertTrace.run(
          runId,
          m.correlationId,
          m.systemId,
          m.channelId,
          m.protocol,
          m.side,
          m.direction,
          m.phase,
          m.operation,
          m.address,
          m.status,
          JSON.stringify(m.headers),
          payload,
          m.size,
          m.ts,
          m.durationMs,
          m.error,
          JSON.stringify(m.faults),
        );
      }
      for (const s of steps) {
        this.insertStep.run(
          runId,
          s.nodeId,
          s.kind,
          s.label,
          s.iteration,
          s.status,
          s.startedAt,
          s.durationMs,
          s.attempts,
          s.correlationId,
          s.message,
          jsonOf({ assertions: s.assertions, data: s.data ?? null }),
        );
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  async steps(q: StepQuery): Promise<{ total: number; items: StepRow[] }> {
    const where = and(
      eq(t.stepResults.runId, q.runId),
      q.nodeId ? eq(t.stepResults.nodeId, q.nodeId) : undefined,
      q.status ? eq(t.stepResults.status, q.status) : undefined,
    );
    const rows = await this.orm
      .select()
      .from(t.stepResults)
      .where(where)
      .orderBy(asc(t.stepResults.seq))
      .limit(q.limit)
      .offset(q.offset);
    const [total] = await this.orm.select({ n: count() }).from(t.stepResults).where(where);
    return {
      total: total!.n,
      items: rows.map(({ detail, ...r }) => ({ ...r, ...(detail as object) }) as unknown as StepRow),
    };
  }

  async traces(q: TraceQuery): Promise<{ total: number; items: TraceRow[] }> {
    const c = t.traceMessages;
    const filters: (SQL | undefined)[] = [
      q.runId ? eq(c.runId, q.runId) : undefined,
      q.correlationId ? eq(c.correlationId, q.correlationId) : undefined,
      q.channelId ? eq(c.channelId, q.channelId) : undefined,
      q.onlyProblems ? or(ne(c.error, ''), ne(c.faults, [])) : undefined,
      q.text
        ? or(contains(c.payload, q.text), contains(c.address, q.text), contains(c.correlationId, q.text))
        : undefined,
    ];
    const where = and(...filters);
    const rows = await this.orm
      .select()
      .from(c)
      .where(where)
      .orderBy(asc(c.ts), asc(c.seq))
      .limit(q.limit)
      .offset(q.offset);
    const [total] = await this.orm.select({ n: count() }).from(c).where(where);
    return {
      total: total!.n,
      items: rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }) as unknown as TraceRow),
    };
  }

  /** Correlation IDs of a run with their span, slowest first. */
  flows(
    runId: string,
    limit: number,
  ): { correlationId: string; messages: number; startedAt: number; durationMs: number; errors: number }[] {
    return this.db
      .prepare(
        `SELECT correlation_id AS correlationId, COUNT(*) AS messages, MIN(ts) AS startedAt,
                MAX(ts + CASE WHEN phase = 'message' THEN duration_ms ELSE 0 END) - MIN(ts) AS durationMs,
                SUM(error <> '') AS errors
         FROM trace_messages WHERE run_id = ? AND correlation_id <> ''
         GROUP BY correlation_id ORDER BY durationMs DESC LIMIT ?`,
      )
      .all(runId, limit) as never;
  }
}

function getColumns() {
  const {
    id,
    kind,
    origin,
    scenarioId,
    scenarioName,
    environmentId,
    environmentName,
    mode,
    status,
    startedAt,
    finishedAt,
    summary,
    snapshot,
  } = t.runs;
  return {
    id,
    kind,
    origin,
    scenarioId,
    scenarioName,
    environmentId,
    environmentName,
    mode,
    status,
    startedAt,
    finishedAt,
    summary,
    snapshot,
  };
}
