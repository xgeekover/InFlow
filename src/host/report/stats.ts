import { bindingOf } from '../../core/mode.ts';
import { percentile } from '../../core/stats.ts';
import type { ReportData } from './writer.ts';

export interface ChannelStats {
  system: string;
  channel: string;
  messages: number;
  errors: number;
  responses: number;
  average: number;
  p95: number;
  max: number;
}

/** Timing per channel, taken from the messages the report contains. */
export function channelStats({ snapshot, messages }: ReportData): ChannelStats[] {
  return snapshot.defs.channels.flatMap((c) => {
    const mine = messages.items.filter((m) => m.channelId === c.id);
    if (mine.length === 0) return [];
    // The request carries the time of its answer; counting the answer too would count it twice.
    const times = mine
      .filter((m) => m.side === 'peer' && m.direction === 'out' && m.durationMs > 0 && !m.error)
      .map((m) => m.durationMs)
      .sort((a, b) => a - b);
    return [
      {
        system: snapshot.defs.systems.find((s) => s.id === c.systemId)?.name ?? '',
        channel: c.name,
        messages: mine.length,
        errors: mine.filter((m) => m.error).length,
        responses: times.length,
        average: times.length ? times.reduce((a, b) => a + b, 0) / times.length : 0,
        p95: times.length ? percentile(times, 95) : 0,
        max: times.at(-1) ?? 0,
      },
    ];
  });
}
export const bindings = ({ snapshot }: ReportData) =>
  snapshot.defs.systems.map((s) => ({ name: s.name, role: s.role, binding: bindingOf(snapshot.environment, s.id) }));

export function stamp(ts: number, language: string): string {
  return new Date(ts).toLocaleString(language, { dateStyle: 'medium', timeStyle: 'medium' });
}
export function clock(ts: number): string {
  const d = new Date(ts);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}
export const text = (v: unknown) =>
  v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
export const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
