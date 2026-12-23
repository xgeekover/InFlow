import { useLocale } from '@/i18n/index.tsx';
import type { Defs } from '@/lib/definitions.ts';
import { useStore } from '@/lib/store.ts';
import { Select } from './ui/select.tsx';

/** Which environment lines and load tests use. Without one, every system is simulated. */
export function EnvironmentSelect({ defs }: { defs: Defs }) {
  const { t } = useLocale();
  return (
    <Select
      aria-label={t.nav.environments}
      className="w-auto min-w-36 max-w-64"
      value={useChosenEnvironment(defs) ?? ''}
      onChange={(id) => useStore.getState().set({ environmentId: id || null })}
      options={[
        { value: '', label: t.designer.noEnvironmentNeeded },
        ...defs.environments.map((e) => ({ value: e.id, label: e.name })),
      ]}
    />
  );
}
export function useChosenEnvironment(defs: Defs): string | null {
  const id = useStore((s) => s.environmentId);
  return defs.environments.some((e) => e.id === id) ? id : null;
}
