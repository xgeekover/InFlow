import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { EntityKind, EntityOf } from '../../shared/model.ts';
import { useLocale } from '../i18n/index.tsx';
import { ApiError, call } from './api.ts';
import { toast, useStore } from './store.ts';

/** The same empty list every time, so effects that depend on it do not run on each render. */
const NONE: never[] = [];

export function useManifests() {
  return (
    useQuery({
      queryKey: ['manifests'],
      queryFn: () => call('catalog.manifests', null),
      staleTime: Number.POSITIVE_INFINITY,
    }).data ?? NONE
  );
}
export function useEntities<K extends EntityKind>(kind: K) {
  const q = useQuery({
    queryKey: ['entities', kind],
    queryFn: () => call('entity.list', { kind }) as Promise<EntityOf<K>[]>,
  });
  return { items: q.data ?? NONE, loaded: q.isSuccess };
}
export function useSettings() {
  return useQuery({ queryKey: ['settings'], queryFn: () => call('settings.get', null) }).data;
}

/** Turns an error code into the user's language when there is a sentence for it. */
export function useErrorText() {
  const { t } = useLocale();
  return (e: unknown) => {
    if (!(e instanceof ApiError)) return e instanceof Error ? e.message : String(e);
    const text = t.error[e.code] ?? e.message;
    const where = Array.isArray(e.issues)
      ? (e.issues as { path?: string }[]).flatMap((i) => (i.path ? [i.path] : []))
      : [];
    return where.length > 0 ? `${text} (${where.slice(0, 3).join(', ')})` : text;
  };
}

export function useSave() {
  const client = useQueryClient();
  const errorText = useErrorText();
  const { t } = useLocale();
  return useMutation({
    mutationFn: ({ kind, value }: { kind: EntityKind; value: object; quiet?: boolean }) =>
      call('entity.save', { kind, value: value as Record<string, unknown> }),
    onSuccess: (_d, { kind, quiet }) => {
      if (!quiet) toast('ok', t.common.saved);
      return client.invalidateQueries({ queryKey: ['entities', kind] });
    },
    onError: (e) => toast('bad', errorText(e)),
  });
}
export function useRemove() {
  const client = useQueryClient();
  const errorText = useErrorText();
  const { t } = useLocale();
  return useMutation({
    mutationFn: ({ kind, id }: { kind: EntityKind; id: string }) => call('entity.remove', { kind, id }),
    onSuccess: () => {
      toast('ok', t.common.removed);
      // Removing a system also removes its channels and interfaces.
      return client.invalidateQueries({ queryKey: ['entities'] });
    },
    onError: (e) => toast('bad', errorText(e)),
  });
}

/** Starts or stops something in the engine and shows the new state at once. */
export function useAct() {
  const client = useQueryClient();
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const act = async (what: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await what();
      // The next regular look at everything is up to a second away.
      useStore.setState({ monitor: await call('monitor.now', null) });
      void client.invalidateQueries({ queryKey: ['runs'] });
    } catch (e) {
      toast('bad', errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return { act, busy };
}
