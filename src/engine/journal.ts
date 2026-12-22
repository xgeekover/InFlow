import { COPY } from '../core/fault.ts';
import type { Side, TraceMessage } from '../shared/model.ts';

/** Status of a message that a rule or generator could not send. */
export const LOST = 'lost';

export interface JournalEntry {
  message: TraceMessage;
  /** Set once an expect step has used the message, so two steps never count the same one. */
  consumed: boolean;
}

class Bucket {
  readonly all: JournalEntry[] = [];
  readonly byCorrelation = new Map<string, JournalEntry[]>();
  add(entry: JournalEntry) {
    this.all.push(entry);
    const id = entry.message.correlationId;
    if (!id) return;
    const list = this.byCorrelation.get(id);
    if (list) list.push(entry);
    else this.byCorrelation.set(id, [entry]);
  }
}

export interface JournalQuery {
  channelId: string;
  side: Side;
  direction: 'in' | 'out';
  correlationId?: string;
}

/** Every message of the current run, indexed the way expect and verify steps look for them. */
export class Journal {
  private readonly buckets = new Map<string, Bucket>();
  private readonly listeners = new Set<() => void>();
  count = 0;
  bytes = 0;

  add(messages: TraceMessage[]) {
    for (const message of messages) {
      this.count++;
      // Responses belong to the request step; only messages in their own right can be awaited.
      if (message.phase === 'response' || message.operation === 'rule') continue;
      // A failed step is reported by the step and may be repeated. Nobody repeats what a rule failed to send.
      if (message.error && message.status !== LOST) continue;
      if (message.direction === 'out') {
        // Counted once per send: a message lost on the way was still sent, and an injected copy was not.
        if (message.faults.includes(COPY)) continue;
      } else if (message.status === 'dropped') continue;
      this.bytes += message.size;
      const key = `${message.channelId}|${message.side}|${message.direction}`;
      let bucket = this.buckets.get(key);
      if (!bucket) {
        bucket = new Bucket();
        this.buckets.set(key, bucket);
      }
      bucket.add({ message, consumed: false });
    }
    for (const listener of [...this.listeners]) listener();
  }

  entries(q: JournalQuery): readonly JournalEntry[] {
    const bucket = this.buckets.get(`${q.channelId}|${q.side}|${q.direction}`);
    if (!bucket) return [];
    return q.correlationId === undefined ? bucket.all : (bucket.byCorrelation.get(q.correlationId) ?? []);
  }

  /** Runs `check` now and after every new batch until it returns a value or time runs out. */
  waitUntil<T>(check: () => T | undefined, timeoutMs: number, signal: AbortSignal): Promise<T | undefined> {
    const first = check();
    if (first !== undefined || timeoutMs <= 0) return Promise.resolve(first);
    return new Promise((resolve, reject) => {
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        this.listeners.delete(onChange);
        signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onChange = () => {
        try {
          const found = check();
          if (found !== undefined) finish(() => resolve(found));
        } catch (e) {
          finish(() => reject(e));
        }
      };
      const onAbort = () => finish(() => reject(signal.reason));
      const timer = setTimeout(() => finish(() => resolve(undefined)), timeoutMs);
      this.listeners.add(onChange);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
