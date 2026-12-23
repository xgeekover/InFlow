import { Histogram, type HistogramData } from '../core/histogram.ts';
import { getPath } from '../core/path.ts';
import type { LoadTest } from '../shared/model.ts';

/** How many requests should have been sent `ms` after the start, when the rate moves in straight lines. */
export class Profile {
  private readonly parts: { from: number; to: number; r0: number; r1: number; sent: number }[] = [];
  readonly durationMs: number;
  readonly total: number;

  constructor(test: Pick<LoadTest, 'startRate' | 'stages'>, share = 1) {
    let at = 0;
    let rate = test.startRate * share;
    let sent = 0;
    for (const s of test.stages) {
      const next = s.rate * share;
      const to = at + s.seconds * 1000;
      this.parts.push({ from: at, to, r0: rate, r1: next, sent });
      sent += ((rate + next) / 2) * s.seconds;
      at = to;
      rate = next;
    }
    this.durationMs = at;
    this.total = Math.floor(sent);
  }
  due(ms: number): number {
    for (const p of this.parts) {
      if (ms >= p.to) continue;
      const t = Math.max(0, ms - p.from) / 1000;
      const slope = (p.r1 - p.r0) / ((p.to - p.from) / 1000);
      return Math.floor(p.sent + p.r0 * t + (slope * t * t) / 2);
    }
    return this.total;
  }
  rate(ms: number): number {
    const p = this.parts.find((x) => ms < x.to);
    if (!p) return 0;
    return p.r0 + ((p.r1 - p.r0) * Math.max(0, ms - p.from)) / (p.to - p.from);
  }
}

/** Remembers which numbers arrived, one bit each, however many there are. */
export class Arrivals {
  private bits = new Uint32Array(1 << 14);
  unique = 0;
  duplicates = 0;
  /** Not one of ours: too high, negative or no number at all. */
  foreign = 0;
  private readonly max: number;

  constructor(max = 2 ** 31) {
    this.max = max;
  }
  add(value: unknown): boolean {
    const seq = typeof value === 'number' ? value : Number(value);
    if (value === null || value === '' || !Number.isInteger(seq) || seq < 0 || seq >= this.max) {
      this.foreign++;
      return false;
    }
    const word = Math.floor(seq / 32);
    if (word >= this.bits.length) {
      const grown = new Uint32Array(Math.max(word + 1, this.bits.length * 2));
      grown.set(this.bits);
      this.bits = grown;
    }
    const bit = 1 << (seq % 32);
    if (this.bits[word]! & bit) {
      this.duplicates++;
      return false;
    }
    this.bits[word]! |= bit;
    this.unique++;
    return true;
  }
}

export interface Arrived {
  unique: number;
  duplicates: number;
  foreign: number;
  latency: HistogramData;
}
/** The far end of a load test: what came through, how often and how long it took. */
export class FarEnd {
  private readonly arrivals = new Arrivals();
  private readonly latency = new Histogram();
  private readonly measure: NonNullable<LoadTest['measure']>;
  private last = Date.now();

  constructor(measure: NonNullable<LoadTest['measure']>) {
    this.measure = measure;
  }
  accept(payload: unknown, at: number) {
    this.last = Date.now();
    if (!this.arrivals.add(getPath(payload, this.measure.seqPath))) return;
    const sentAt = Number(getPath(payload, this.measure.sentAtPath));
    if (sentAt > 0) this.latency.record(at - sentAt);
  }
  /** Figures so far, with the latencies since the last time. */
  take(): Arrived {
    const { unique, duplicates, foreign } = this.arrivals;
    return { unique, duplicates, foreign, latency: this.latency.drain() };
  }
  /** Waits until as many arrived as were sent, or until nothing has come for a while. */
  async expect(total: number): Promise<Arrived> {
    const { waitMs } = this.measure;
    const until = Date.now() + waitMs * 10;
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    this.last = Date.now();
    while (this.arrivals.unique < total && Date.now() < until && Date.now() - this.last < waitMs) await pause(50);
    // A moment more, or a copy that comes late would not be counted.
    await pause(Math.min(500, waitMs));
    return this.take();
  }
}

export interface LoadCounters {
  sent: number;
  ok: number;
  failed: number;
  /** Largest delay between when a request should have gone out and when it did. */
  behindMs: number;
  inFlight: number;
  peakInFlight: number;
}
export interface LoadFigures extends LoadCounters {
  seconds: number;
  /** Finished per second over the whole test. */
  rate: number;
  peakRate: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  errorRate: number;
  received: number;
  lost: number;
  duplicates: number;
  e2eP95: number;
  e2eP99: number;
}

/** Limits that were not kept, in words. An empty list means that the test passed. */
export function judge(f: LoadFigures, { limits, measure }: Pick<LoadTest, 'limits' | 'measure'>): string[] {
  const out: string[] = [];
  const over = (name: string, value: number, limit: number, unit: string) =>
    out.push(`${name} ${Math.round(value * 100) / 100}${unit} (limit ${limit}${unit})`);
  if (f.sent === 0) out.push('Nothing was sent');
  if (limits.minRate > 0 && f.rate < limits.minRate) over('Rate', f.rate, limits.minRate, '/s');
  if (limits.maxP95Ms > 0 && f.p95 > limits.maxP95Ms) over('P95', f.p95, limits.maxP95Ms, ' ms');
  if (limits.maxP99Ms > 0 && f.p99 > limits.maxP99Ms) over('P99', f.p99, limits.maxP99Ms, ' ms');
  if (f.errorRate > limits.maxErrorRate) over('Errors', f.errorRate * 100, limits.maxErrorRate * 100, '%');
  if (measure && f.lost > limits.maxLost) over('Lost', f.lost, limits.maxLost, '');
  if (measure && f.duplicates > limits.maxDuplicates) over('Duplicates', f.duplicates, limits.maxDuplicates, '');
  return out;
}
