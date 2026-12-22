import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { and, asc, count, desc, eq, inArray, ne, or, type SQL, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { StepQuery, StepRow, TraceQuery, TraceRow } from '../../shared/ipc.ts';
import {
  ENTITIES,
  type EntityKind,
  type EntityOf,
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
} as const;

function toRow(kind: EntityKind, entity: Record<string, unknown>): Record<string, unknown> {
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

export class Storage {
  private readonly db: DatabaseSync;
  private readonly orm: Orm;
  private readonly insertTrace: StatementSync;
  private readonly insertStep: StatementSync;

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
  async finishRun(id: string, status: RunStatus, finishedAt: number, summary: RunSummary | null): Promise<void> {
    await this.orm.update(t.runs).set({ status, finishedAt, summary }).where(eq(t.runs.id, id));
  }
  /** Runs left behind by a crash can never finish on their own. */
  async abortStaleRuns(): Promise<void> {
    await this.orm
      .update(t.runs)
      .set({ status: 'aborted', finishedAt: Date.now() })
      .where(eq(t.runs.status, 'running'));
  }
  async runs(limit: number, offset: number): Promise<{ total: number; items: RunRecord[] }> {
    const { snapshot: _snapshot, ...columns } = getColumns();
    const items = (await this.orm
      .select(columns)
      .from(t.runs)
      .orderBy(desc(t.runs.startedAt))
      .limit(limit)
      .offset(offset)) as RunRecord[];
    const [total] = await this.orm.select({ n: count() }).from(t.runs);
    return { total: total!.n, items };
  }
  async run(id: string): Promise<{ run: RunRecord; snapshot: unknown }> {
    const [row] = await this.orm.select().from(t.runs).where(eq(t.runs.id, id));
    if (!row) throw new AppError('notFound', 'The run does not exist');
    const { snapshot, ...run } = row;
    return { run: run as RunRecord, snapshot };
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
      eq(c.runId, q.runId),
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
