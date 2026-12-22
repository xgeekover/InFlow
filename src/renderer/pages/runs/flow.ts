import type { TraceRow } from '../../../shared/ipc.ts';

/** One arrow of the sequence view. Both ends are known only when the system is simulated. */
export interface Hop {
  seq: number;
  message: TraceRow;
  toSystem: boolean;
  systemId: string;
  ts: number;
  /** Time between the two ends, when both were seen. */
  transitMs: number | null;
}

/** Joins what one side sent with what the other side received, first in, first out. */
export function toHops(messages: TraceRow[]): Hop[] {
  const waiting = new Map<string, Hop[]>();
  const hops: Hop[] = [];
  for (const m of [...messages].sort((a, b) => a.ts - b.ts || a.seq - b.seq)) {
    const toSystem = (m.side === 'peer') === (m.direction === 'out');
    const key = `${m.channelId}|${toSystem}|${m.phase}`;
    if (m.direction === 'in') {
      const sent = waiting.get(key)?.shift();
      if (sent) {
        sent.transitMs = m.ts - sent.ts;
        // The receiving end knows more, such as a fault or an error.
        if (m.error || m.faults.length > 0)
          sent.message = {
            ...sent.message,
            error: sent.message.error || m.error,
            faults: [...new Set([...sent.message.faults, ...m.faults])],
          };
        continue;
      }
    }
    const hop: Hop = { seq: m.seq, message: m, toSystem, systemId: m.systemId, ts: m.ts, transitMs: null };
    hops.push(hop);
    if (m.direction === 'out') waiting.set(key, [...(waiting.get(key) ?? []), hop]);
  }
  return hops;
}
