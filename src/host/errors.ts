import { shapeOf } from '../core/tally.ts';
import type { ErrorGroup, ErrorOverview, ErrorSubject } from '../shared/ipc.ts';
import type { RunKind, RunStatus } from '../shared/model.ts';
import type { StorageClient } from './storage-client.ts';

interface Subject {
  kind: RunKind;
  id: string;
  name: string;
}
/** What an error belongs to. */
export interface ErrorOwner extends Subject {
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
/** One error at one step within one window of time. `runId` is the last run that had it. */
interface Row extends ErrorOwner {
  where: string;
  /** Empty for those that were too many different ones to keep apart. */
  text: string;
  count: number;
  handled: number;
  firstTs: number;
  lastTs: number;
}
/** Runs that came to an end within one window of time. */
interface Ended extends Subject {
  passed: number;
  failed: number;
  ts: number;
}
interface Stored {
  rows: Row[];
  ended: Ended[];
}

const WINDOW_MS = 10_000;
/** What is on the disk is counted by the minute. */
const MINUTE_MS = 60_000;
/** Older windows are read from the disk. */
const KEEP_MS = 3_600_000;
/** Different errors within one window: together, of one subject, and those that each subject may have in any case. */
const MAX_ROWS = 100;
const MAX_OF_ONE = 20;
const MIN_OF_ONE = 3;
const MAX_TEXT = 500;
const MAX_GROUPS = 200;
const GROUPS_OF_ONE = 5;
const BUCKETS = 60;
/** What the number beside the page counts. */
const LATELY_MINUTES = 10;
/** Kept with the measurements, and for as long as they are. */
const SUBJECT = 'errors';

/** The period up to now, in whole parts, so that the bars stay where they are while time goes on. */
function periodOf(minutes: number, now: number): { from: number; width: number } {
  const width = (minutes * 60_000) / BUCKETS;
  return { from: (Math.floor(now / width) - BUCKETS + 1) * width, width };
}
const keyOf = (r: Pick<Row, 'kind' | 'id'>) => `${r.kind}:${r.id}`;
const kindOfError = (r: Row) => `${keyOf(r)}|${r.where}|${shapeOf(r.text)}`;
/** What `r` says is added to `known`, and the later of the two says how it looks. */
function merge(known: Row, r: Row) {
  known.count += r.count;
  known.handled += r.handled;
  known.firstTs = Math.min(known.firstTs, r.firstTs);
  if (r.lastTs < known.lastTs) return;
  known.lastTs = r.lastTs;
  known.name = r.name;
  known.text = r.text;
  known.runId = r.runId;
}

/** Counts of one stretch of time. However much goes wrong, it stays small. */
class Counts {
  readonly ts: number;
  readonly slot: number;
  private readonly rows = new Map<string, Row>();
  private readonly ended = new Map<string, Ended>();
  private readonly kinds = new Map<string, number>();

  constructor(ts: number, slot: number) {
    this.ts = ts;
    this.slot = slot;
  }
  get empty(): boolean {
    return this.rows.size === 0 && this.ended.size === 0;
  }
  add(r: Row) {
    const owner = keyOf(r);
    let key = kindOfError(r);
    let row = r;
    if (!this.rows.has(key)) {
      const own = this.kinds.get(owner) ?? 0;
      const fits = own < MIN_OF_ONE || (own < MAX_OF_ONE && this.rows.size < MAX_ROWS);
      if (r.text !== '' && fits) this.kinds.set(owner, own + 1);
      else {
        // Which step and which run it was cannot be said for all of them.
        row = { ...r, where: '', text: '', runId: '' };
        key = kindOfError(row);
      }
    }
    const known = this.rows.get(key);
    if (known) merge(known, row);
    else this.rows.set(key, { ...row });
  }
  end(e: Ended) {
    const known = this.ended.get(keyOf(e));
    if (!known) {
      this.ended.set(keyOf(e), { ...e });
      return;
    }
    known.passed += e.passed;
    known.failed += e.failed;
    known.ts = Math.max(known.ts, e.ts);
    known.name = e.name;
  }
  read(): Stored {
    return { rows: [...this.rows.values()], ended: [...this.ended.values()] };
  }
}

/**
 * Every error of everything that runs, in one place: how often, when, and where it happened.
 * The same error counts up, so a storm of them stays small.
 */
export class ErrorLog {
  private readonly storage: Pick<StorageClient, 'addMetrics' | 'metrics' | 'openRuns'>;
  private readonly now: () => number;
  /** The last one is still being counted. */
  private windows: Counts[] = [];
  private minute: Counts;
  /** Whether the last window is part of what is on the disk. */
  private stored = true;
  /** Everything since then is in memory. Nothing that was stored before begins later. */
  private since: number;

  constructor(storage: ErrorLog['storage'], now: () => number = Date.now) {
    this.storage = storage;
    this.now = now;
    this.since = now();
    this.minute = new Counts(this.since, Math.floor(this.since / MINUTE_MS));
  }

  add(owner: ErrorOwner, text: string, { where = '', count = 1, handled = false }: ErrorDetail = {}) {
    if (count <= 0) return;
    const ts = this.now();
    const { kind, id, name, runId } = owner;
    this.window(ts).add({
      kind,
      id,
      name,
      runId,
      where,
      text: text.slice(0, MAX_TEXT),
      count,
      handled: handled ? count : 0,
      firstTs: ts,
      lastTs: ts,
    });
  }
  /** A run is over. One that was stopped is neither a success nor a failure. */
  ended({ kind, id, name }: Subject, status: RunStatus) {
    const failed = Number(status === 'failed' || status === 'aborted');
    const passed = Number(status === 'passed');
    const ts = this.now();
    if (failed + passed > 0) this.window(ts).end({ kind, id, name, passed, failed, ts });
  }

  /** Called once a second. */
  tick() {
    this.turn(this.now());
  }
  private window(ts: number): Counts {
    this.turn(ts);
    let open = this.windows.at(-1);
    const slot = Math.floor(ts / WINDOW_MS);
    if (open?.slot !== slot) {
      open = new Counts(ts, slot);
      this.windows.push(open);
      this.stored = false;
    }
    return open;
  }
  private turn(ts: number) {
    if (!this.stored && this.windows.at(-1)!.slot !== Math.floor(ts / WINDOW_MS)) void this.store();
    const old = Math.floor((ts - KEEP_MS) / MINUTE_MS) * MINUTE_MS;
    if (old <= this.since) return;
    this.windows = this.windows.filter((w) => w.ts >= old);
    this.since = old;
  }
  /** Writes the minute again with every window, so that a crash costs seconds and not a minute. */
  private store(): Promise<void> {
    if (this.stored) return Promise.resolve();
    this.stored = true;
    const last = this.windows.at(-1)!;
    const slot = Math.floor(last.ts / MINUTE_MS);
    // A clock that was set back must not write over what is there.
    if (slot !== this.minute.slot) this.minute = new Counts(Math.max(slot * MINUTE_MS, this.minute.ts + 1), slot);
    const { rows, ended } = last.read();
    for (const r of rows) this.minute.add(r);
    for (const e of ended) this.minute.end(e);
    return this.storage
      .addMetrics([{ subject: SUBJECT, ts: this.minute.ts, data: this.minute.read() }])
      .catch(() => {});
  }
  /** Nothing is lost when the app closes. */
  stop(): Promise<void> {
    return this.store();
  }

  /** Errors of the last ten minutes, the same period as on the page. */
  get lately(): number {
    const { from } = periodOf(LATELY_MINUTES, this.now());
    let n = 0;
    for (const w of this.windows)
      if (w.ts >= from - WINDOW_MS) for (const r of w.read().rows) if (r.lastTs >= from) n += r.count;
    return n;
  }

  async overview(minutes: number): Promise<ErrorOverview> {
    const { from, width } = periodOf(minutes, this.now());
    const { since } = this;
    const parts = this.windows.map((w) => w.read());
    const [disk, open] = await Promise.all([
      from < since ? this.storage.metrics(SUBJECT, from - MINUTE_MS) : [],
      this.storage.openRuns(),
    ]);
    for (const { ts, data } of disk) if (ts < since) parts.push(data as Stored);

    const subjects = new Map<string, ErrorSubject>();
    const subject = (of: Subject): ErrorSubject => {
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
          groups: 0,
          lastText: '',
          lastTs: 0,
          series: new Array(BUCKETS).fill(0),
        };
        subjects.set(key, s);
      }
      return s;
    };
    // What runs now carries the name of today.
    for (const c of open) Object.assign(subject(c), c);
    const groups = new Map<string, Row>();
    for (const { rows, ended } of parts) {
      for (const e of ended) {
        if (e.ts < from) continue;
        const s = subject(e);
        s.passed += e.passed;
        s.failed += e.failed;
      }
      for (const r of rows) {
        if (r.lastTs < from) continue;
        const s = subject(r);
        s.errors += r.count;
        s.handled += r.handled;
        s.series[Math.min(BUCKETS - 1, Math.floor((r.lastTs - from) / width))]! += r.count;
        if (r.lastTs >= s.lastTs) {
          s.lastTs = r.lastTs;
          s.lastText = r.text;
        }
        const key = kindOfError(r);
        const g = groups.get(key);
        if (g) merge(g, r);
        else {
          groups.set(key, { ...r });
          s.groups++;
        }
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
      groups: latest(groups),
      groupCount: groups.size,
    };
  }
}

/** The latest ones, with some of each subject, so that one that fails in many ways does not hide the others. */
function latest(groups: Map<string, Row>): ErrorGroup[] {
  const all = [...groups].map(([key, r]) => ({ key, ...r })).sort((a, b) => b.lastTs - a.lastTs);
  const own = new Map<string, number>();
  const first = new Set<ErrorGroup>();
  for (const g of all) {
    const n = own.get(keyOf(g)) ?? 0;
    own.set(keyOf(g), n + 1);
    if (n < GROUPS_OF_ONE) first.add(g);
  }
  let left = MAX_GROUPS - first.size;
  return all.filter((g) => first.has(g) || left-- > 0);
}
