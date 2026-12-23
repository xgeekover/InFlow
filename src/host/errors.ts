import { shapeOf } from '../core/tally.ts';
import type { ErrorGroup, ErrorOverview, ErrorSubject } from '../shared/ipc.ts';
import type { RunKind } from '../shared/model.ts';
import type { StorageClient } from './storage-client.ts';

/** What an error belongs to. */
export interface ErrorOwner {
  kind: RunKind;
  id: string;
  name: string;
  /** Empty when it never became a run. */
  runId: string;
}
interface ErrorDetail {
  /** Name of the step. */
  where?: string;
  count?: number;
  /** The flow has a path of its own for this error and went on there. */
  handled?: boolean;
}
/** One error of one run within one window of time. */
interface Row extends ErrorOwner {
  where: string;
  text: string;
  count: number;
  handled: number;
  firstTs: number;
  lastTs: number;
}

const WINDOW_MS = 10_000;
/** Older windows are read from the disk. */
const KEEP_MS = 3_600_000;
const MAX_ROWS = 500;
const MAX_TEXT = 500;
const MAX_GROUPS = 200;
const BUCKETS = 60;
/** What the number beside the page counts. */
const LATELY_MS = 600_000;
/** Kept with the measurements, and for as long as they are. */
const SUBJECT = 'errors';

const keyOf = (r: Pick<Row, 'kind' | 'id'>) => `${r.kind}:${r.id}`;

/**
 * Every error of everything that runs, in one place: how often, when, and where it happened.
 * The same error of a run counts up within ten seconds, so a storm of them stays small.
 */
export class ErrorLog {
  private readonly storage: Pick<StorageClient, 'addMetrics' | 'metrics' | 'runCounts'>;
  private readonly now: () => number;
  private open = new Map<string, Row>();
  private slot = 0;
  /** `ts` is when the last error of the window happened. */
  private windows: { ts: number; rows: Row[] }[] = [];
  /** Everything since then is in memory. */
  private since: number;

  constructor(storage: ErrorLog['storage'], now: () => number = Date.now) {
    this.storage = storage;
    this.now = now;
    this.since = now();
  }

  add(owner: ErrorOwner, text: string, { where = '', count = 1, handled = false }: ErrorDetail = {}) {
    if (count <= 0) return;
    const ts = this.now();
    this.turn(ts);
    const short = (text || '?').slice(0, MAX_TEXT);
    const own = `${owner.runId}|${keyOf(owner)}|${where}`;
    let key = `${own}|${shapeOf(short)}`;
    if (!this.open.has(key) && this.open.size >= MAX_ROWS) key = keyOf(owner);
    const known = this.open.get(key);
    if (known) {
      known.count += count;
      known.handled += handled ? count : 0;
      known.text = short;
      known.lastTs = ts;
      return;
    }
    const { kind, id, name, runId } = owner;
    this.open.set(key, {
      kind,
      id,
      name,
      runId,
      where,
      text: short,
      count,
      handled: handled ? count : 0,
      firstTs: ts,
      lastTs: ts,
    });
  }

  /** Called once a second. */
  tick() {
    this.turn(this.now());
  }
  private turn(ts: number) {
    const slot = Math.floor(ts / WINDOW_MS);
    if (slot === this.slot) return;
    this.slot = slot;
    if (this.open.size > 0) this.store();
    const old = ts - KEEP_MS;
    if (old <= this.since) return;
    this.windows = this.windows.filter((w) => w.ts >= old);
    this.since = old;
  }
  private store(): Promise<void> {
    const rows = [...this.open.values()];
    this.open = new Map();
    if (rows.length === 0) return Promise.resolve();
    const ts = Math.max(...rows.map((r) => r.lastTs));
    this.windows.push({ ts, rows });
    return this.storage.addMetrics([{ subject: SUBJECT, ts, data: rows }]).catch(() => {});
  }
  /** Nothing is lost when the app closes. */
  stop(): Promise<void> {
    return this.store();
  }

  private recent(since: number): Row[] {
    const closed = this.windows.filter((w) => w.ts >= since).flatMap((w) => w.rows);
    return [...closed, ...this.open.values()].filter((r) => r.lastTs >= since);
  }
  /** Errors of the last ten minutes. */
  get lately(): number {
    return this.recent(this.now() - LATELY_MS).reduce((n, r) => n + r.count, 0);
  }

  async overview(minutes: number): Promise<ErrorOverview> {
    const width = (minutes * 60_000) / BUCKETS;
    // Whole buckets, so that the bars stay where they are while time goes on.
    const from = (Math.floor(this.now() / width) - BUCKETS + 1) * width;
    const kept = this.since;
    const [stored, counts] = await Promise.all([
      from < kept ? this.storage.metrics(SUBJECT, from) : [],
      this.storage.runCounts(from),
    ]);
    const rows = [
      ...(stored as { ts: number; data: Row[] }[]).filter((w) => w.ts < kept).flatMap((w) => w.data),
      ...this.recent(from),
    ].filter((r) => r.lastTs >= from);

    const subjects = new Map<string, ErrorSubject>();
    const subject = (of: Pick<Row, 'kind' | 'id' | 'name'>): ErrorSubject => {
      const key = keyOf(of);
      let s = subjects.get(key);
      if (!s) {
        s = {
          kind: of.kind,
          id: of.id,
          name: of.name,
          running: 0,
          waiting: 0,
          passed: 0,
          failed: 0,
          errors: 0,
          handled: 0,
          lastText: '',
          lastTs: 0,
          runId: '',
          series: new Array(BUCKETS).fill(0),
        };
        subjects.set(key, s);
      }
      return s;
    };
    for (const { startedAt: _, ...c } of counts) Object.assign(subject(c), c);
    const groups = new Map<string, ErrorGroup & { runIds: Set<string> }>();
    for (const r of rows) {
      const s = subject(r);
      s.errors += r.count;
      s.handled += r.handled;
      const at = Math.min(BUCKETS - 1, Math.max(0, Math.floor((r.lastTs - from) / width)));
      s.series[at]! += r.count;
      if (r.lastTs >= s.lastTs) {
        s.lastTs = r.lastTs;
        s.lastText = r.text;
        s.runId = r.runId;
      }
      const key = `${keyOf(r)}|${r.where}|${shapeOf(r.text)}`;
      const g = groups.get(key);
      if (!g) {
        const { kind, id, name, runId, where, text, count, handled, firstTs, lastTs } = r;
        const made = { key, kind, id, name, runId, where, text, count, handled, firstTs, lastTs, runs: 0 };
        groups.set(key, { ...made, runIds: new Set([runId]) });
        continue;
      }
      g.count += r.count;
      g.handled += r.handled;
      g.firstTs = Math.min(g.firstTs, r.firstTs);
      g.runIds.add(r.runId);
      if (r.lastTs >= g.lastTs) {
        g.lastTs = r.lastTs;
        g.text = r.text;
        g.runId = r.runId;
      }
    }
    return {
      from,
      width,
      // What needs a look comes first: what goes wrong, then what is going on.
      subjects: [...subjects.values()].sort(
        (a, b) =>
          Number(b.errors > 0) - Number(a.errors > 0) ||
          Number(b.running + b.waiting > 0) - Number(a.running + a.waiting > 0) ||
          b.errors - a.errors ||
          a.name.localeCompare(b.name),
      ),
      groups: [...groups.values()]
        .sort((a, b) => b.lastTs - a.lastTs)
        .slice(0, MAX_GROUPS)
        .map(({ runIds, ...g }) => ({ ...g, runs: [...runIds].filter(Boolean).length })),
      groupCount: groups.size,
    };
  }
}
