import { useEffect, useState } from 'react';
import { useStore } from './store.ts';

/** An editable copy of a saved item. Leaving the page with changes asks first. */
export function useDraft<T extends { id: string }>(saved: T | null) {
  const [draft, setDraft] = useState<T | null>(saved);
  const [base, setBase] = useState<T | null>(saved);
  // A different item, or a newer version of the same one after saving.
  if (saved !== base) {
    setBase(saved);
    const untouched = JSON.stringify(draft) === JSON.stringify(base);
    if (saved?.id !== draft?.id || untouched || JSON.stringify(saved) === JSON.stringify(draft)) setDraft(saved);
  }
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(saved);
  useEffect(() => {
    useStore.setState({ guard: () => dirty });
    return () => useStore.setState({ guard: null });
  }, [dirty]);
  return { draft, setDraft, dirty };
}
