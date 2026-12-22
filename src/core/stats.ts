export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

export function summarizeLatency(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    avg: sorted.length ? sum / sorted.length : 0,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.at(-1) ?? 0,
  };
}

export interface IntegrityItem {
  key: string;
  ts: number;
}
export interface IntegrityResult {
  sent: number;
  received: number;
  missing: string[];
  /** Keys that arrived that nothing sent. */
  unexpected: string[];
  duplicates: { key: string; count: number }[];
  outOfOrder: number;
  latencies: number[];
  /** Sent messages without a key, which cannot be matched with anything. */
  unkeyed: number;
}

/** Compares sent and received keys. A key sent twice is expected to arrive twice. */
export function checkIntegrity(sent: IntegrityItem[], received: IntegrityItem[]): IntegrityResult {
  const sentByKey = new Map<string, { ts: number; count: number; order: number }>();
  let unkeyed = 0;
  sent.forEach((m, order) => {
    if (m.key === '') {
      unkeyed++;
      return;
    }
    const seen = sentByKey.get(m.key);
    if (seen) seen.count++;
    else sentByKey.set(m.key, { ts: m.ts, count: 1, order });
  });
  const counts = new Map<string, number>();
  const latencies: number[] = [];
  const unexpected = new Set<string>();
  let highest = -1;
  let outOfOrder = 0;
  for (const m of received) {
    const origin = sentByKey.get(m.key);
    const count = (counts.get(m.key) ?? 0) + 1;
    counts.set(m.key, count);
    if (!origin) {
      unexpected.add(m.key);
      continue;
    }
    if (count === 1) {
      latencies.push(Math.max(0, m.ts - origin.ts));
      if (origin.order < highest) outOfOrder++;
      highest = Math.max(highest, origin.order);
    }
  }
  const missing: string[] = [];
  const duplicates: { key: string; count: number }[] = [];
  for (const [key, origin] of sentByKey) {
    const got = counts.get(key) ?? 0;
    for (let i = got; i < origin.count; i++) missing.push(key);
    if (got > origin.count) duplicates.push({ key, count: got - origin.count });
  }
  return {
    sent: sent.length,
    received: received.length,
    missing,
    unexpected: [...unexpected],
    duplicates,
    outOfOrder,
    latencies,
    unkeyed,
  };
}
