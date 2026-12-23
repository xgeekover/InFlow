import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ErrorOverview, MetricPoint } from '../../shared/ipc.ts';
import { call } from './api.ts';
import { useStore } from './store.ts';

const NONE: MetricPoint[] = [];
/** The curve of something, up to now. Asked for again and again while it is on the screen. */
export function useHistory(subject: string, minutes: number, live = true): MetricPoint[] {
  return (
    useQuery({
      queryKey: ['history', subject, minutes],
      queryFn: () => call('monitor.history', { subject, since: Date.now() - minutes * 60_000 }),
      refetchInterval: live ? (minutes > 10 ? 10_000 : 1000) : false,
      placeholderData: keepPreviousData,
      gcTime: 0,
    }).data ?? NONE
  );
}
/**
 * Errors of everything, up to now. Asked for whenever the state of everything arrives, so that the
 * page and the number beside it, which is part of that state, say the same.
 */
export function useErrors(minutes: number): ErrorOverview | undefined {
  const ts = useStore((s) => (minutes > 60 ? 0 : (s.monitor?.ts ?? 0)));
  return useQuery({
    queryKey: ['errors', minutes, ts],
    queryFn: () => call('monitor.errors', { minutes }),
    refetchInterval: minutes > 60 ? 10_000 : false,
    placeholderData: keepPreviousData,
    gcTime: 0,
  }).data;
}
/** Fixed period, for something that has ended. */
export function usePastHistory(subject: string, from: number, until: number | null): MetricPoint[] {
  const all =
    useQuery({
      queryKey: ['history', subject, from, until],
      queryFn: () => call('monitor.history', { subject, since: from }),
      refetchInterval: until === null ? 2000 : false,
    }).data ?? NONE;
  return until === null ? all : all.filter((p) => p.ts <= until + 1500);
}
