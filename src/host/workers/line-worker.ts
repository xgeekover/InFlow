import { globMatch } from '../../core/glob.ts';
import { getPath } from '../../core/path.ts';
import { Tally } from '../../core/tally.ts';
import { renderPayload, renderRecord, renderText, toText } from '../../core/template.ts';
import type { Line, StationEvent } from '../../shared/model.ts';
import { LineCore, type LineEvent } from '../../sim/line.ts';
import { BoundedQueue } from '../../stream/queue.ts';
import { serveJob } from './job-worker.ts';

export interface LineJob {
  line: Line;
  env: Record<string, string>;
}
export interface LineMessage {
  channelId: string;
  side: 'peer' | 'system';
  address: string;
  payload: unknown;
}
export interface LineSend {
  channelId: string;
  actor: 'peer' | 'system';
  operation: string;
  address: string;
  payload: unknown;
  correlationId: string;
}

const TICK_MS = 5;
const REPORT_MS = 1000;
/** Messages that wait for one channel. When it is full the line stands still instead of losing any. */
const QUEUE = 500;
/** Shorter than what the engine waits for the end of this Worker. */
const STOP_MS = 4000;

serveJob<LineJob>(({ line, env }, port) => {
  const queues = new Map<string, BoundedQueue<LineSend>>();
  let full: Promise<void>[] = [];
  const figures = { sent: 0, failed: 0, late: 0, lastError: '' };
  const errors = new Tally();
  const started = new Date();
  /** Messages that are not finished: those in a queue and the one of each queue that is on its way. */
  let open = 0;

  const send = (m: LineSend) => {
    open++;
    const key = `${m.channelId}|${m.actor}`;
    let queue = queues.get(key);
    if (!queue) {
      queue = new BoundedQueue(QUEUE);
      queues.set(key, queue);
      void work(queue);
    }
    const waiting = queue.put(m);
    if (waiting !== true) full.push(waiting.catch(() => {}));
  };
  const work = async (queue: BoundedQueue<LineSend>) => {
    // One after the other: a machine reports what happened in the order in which it happened.
    for (;;) {
      const [m] = await queue.take(1);
      if (!m) return;
      try {
        await port.ask('send', m);
        figures.sent++;
      } catch (e) {
        figures.failed++;
        figures.lastError = (e as Error).message;
        errors.add(figures.lastError);
      }
      open--;
    }
  };

  const render = (e: LineEvent, out: StationEvent): LineSend => {
    const scope = {
      env,
      line: line.name,
      station: { ...e.status },
      item: e.item ? { ...e.item.attributes, id: e.item.id, seq: e.item.seq } : null,
      itemId: e.item?.id ?? '',
      event: e.on,
      detail: e.detail,
      ts: new Date(started.getTime() + e.at / line.speed).toISOString(),
    };
    return {
      channelId: out.channelId,
      actor: out.actor,
      operation: out.operation,
      address: renderText(out.address, scope),
      payload: out.payload.trim()
        ? renderPayload(out.payload, scope, true)
        : {
            event: e.on,
            line: line.name,
            station: e.station.name,
            ...(e.item ? { itemId: e.item.id } : {}),
            ...(e.on === 'status' ? { state: e.status.state, done: e.status.done, inside: e.status.inside } : {}),
            ...(e.detail ? { detail: e.detail } : {}),
            ts: scope.ts,
          },
      correlationId: e.item?.id ?? '',
    };
  };

  const core = new LineCore(
    line,
    (seq, at) => {
      const scope = { env, line: line.name, seq };
      return {
        // `$seq` counts for the whole process, so the number of this line is used instead.
        id: renderText(
          line.itemId.replace(/\{\{\s*\$seq(?:\s+(\d+))?\s*\}\}/g, (_, width?: string) =>
            String(seq).padStart(Number(width ?? 0), '0'),
          ),
          scope,
        ),
        seq,
        attributes: renderRecord(line.attributes, scope),
        createdAt: at,
      };
    },
    (e) => {
      for (const out of e.station.events) if (out.on === e.on) send(render(e, out));
    },
  );

  let timer: NodeJS.Timeout | null = null;
  let reporting: NodeJS.Timeout | null = null;
  let origin = 0;
  let stopped = false;
  const report = () => {
    port.report('stats', { ...core.snapshot(), ...figures, waiting: open });
    const failed = errors.take();
    if (failed.length > 0) port.report('errors', failed);
  };
  const settle = async (ms: number) => {
    for (const end = Date.now() + ms; open > 0 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
  };

  const tick = async () => {
    if (stopped) return;
    if (full.length > 0) {
      const waiting = full;
      full = [];
      const from = performance.now();
      await Promise.all(waiting);
      // The time spent waiting does not count for the line, or it would rush afterwards to catch up.
      origin += performance.now() - from;
      figures.late++;
    }
    core.advance((performance.now() - origin) * line.speed);
    if (core.over) {
      stopped = true;
      // However slow the other side is: each message ends by itself, at the latest with its time limit.
      await settle(Number.POSITIVE_INFINITY);
      report();
      port.report('finished', null);
      return;
    }
    const next = core.next;
    const wait = next === null ? 50 : next / line.speed - (performance.now() - origin);
    timer = setTimeout(() => void tick(), Math.min(50, Math.max(TICK_MS, wait)));
  };

  return {
    start: async () => {
      origin = performance.now();
      reporting = setInterval(report, REPORT_MS);
      void tick();
    },
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (reporting) clearInterval(reporting);
      await settle(STOP_MS);
      if (open > 0) {
        figures.failed += open;
        figures.lastError = 'The line was stopped before it was sent';
        errors.add(figures.lastError, '', open);
      }
      for (const q of queues.values()) q.close();
      report();
      return { complete: true };
    },
    stats: () => ({ ...core.snapshot(), ...figures, waiting: open }),
    /** A message that arrived for one of the channels on which stations wait for a permit. */
    message: (m: LineMessage) => {
      for (const s of line.stations) {
        const p = s.permit;
        if (!p || p.channelId !== m.channelId || p.side !== m.side || !globMatch(p.address, m.address)) continue;
        const id = toText(getPath(m.payload, p.itemKey));
        if (id) core.permit(s.id, id);
      }
    },
  };
});
