import type { LatencySummary } from '../shared/model.ts';

/** Every bucket is 5 % wider than the one before, so a percentile is at most 5 % off. */
const GROWTH = Math.log(1.05);
const FIRST = 0.01;
const SIZE = 480;

export interface HistogramData {
  /** Bucket index and count, only for buckets that are in use. */
  buckets: [number, number][];
  count: number;
  sum: number;
  max: number;
}

/** Latencies of any number of events in a fixed amount of memory. */
export class Histogram {
  private readonly buckets = new Float64Array(SIZE);
  count = 0;
  sum = 0;
  max = 0;

  record(ms: number, times = 1) {
    const value = ms > 0 ? ms : 0;
    const i = value <= FIRST ? 0 : Math.min(SIZE - 1, Math.ceil(Math.log(value / FIRST) / GROWTH));
    this.buckets[i]! += times;
    this.count += times;
    this.sum += value * times;
    if (value > this.max) this.max = value;
  }
  add(data: HistogramData): this {
    for (const [i, n] of data.buckets) this.buckets[i]! += n;
    this.count += data.count;
    this.sum += data.sum;
    if (data.max > this.max) this.max = data.max;
    return this;
  }
  percentile(p: number): number {
    if (this.count === 0) return 0;
    const wanted = Math.max(1, Math.ceil((p / 100) * this.count));
    let seen = 0;
    for (let i = 0; i < SIZE; i++) {
      seen += this.buckets[i]!;
      if (seen >= wanted) return Math.min(this.max, FIRST * Math.exp(i * GROWTH));
    }
    return this.max;
  }
  /** Takes everything out, so that the next call has only what came after. */
  drain(): HistogramData {
    const buckets: [number, number][] = [];
    for (let i = 0; i < SIZE; i++) if (this.buckets[i]! > 0) buckets.push([i, this.buckets[i]!]);
    const data = { buckets, count: this.count, sum: this.sum, max: this.max };
    this.buckets.fill(0);
    this.count = 0;
    this.sum = 0;
    this.max = 0;
    return data;
  }
  summary(): LatencySummary {
    return {
      count: this.count,
      avg: this.count ? this.sum / this.count : 0,
      p50: this.percentile(50),
      p95: this.percentile(95),
      p99: this.percentile(99),
      max: this.max,
    };
  }
}
