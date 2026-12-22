import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from './store.ts';

const TRIMMED = new Set(['name', 'role', 'path', 'target']);
/** Text for comparing. Saving trims names, so blanks around one are not a change. */
export function fingerprint(value: unknown): string {
  return JSON.stringify(value, function (this: object, key, v) {
    const isEntity = 'id' in this || 'required' in this || 'transform' in this;
    return isEntity && typeof v === 'string' && TRIMMED.has(key) ? v.trim() : v;
  });
}

/** An editable copy of a saved item. Leaving the page with changes asks first. */
export function useDraft<T extends { id: string }>(saved: T | null) {
  const [draft, setState] = useState<T | null>(saved);
  const [base, setBase] = useState<T | null>(saved);
  // A different item, or a newer version of the same one after saving.
  if (saved !== base) {
    setBase(saved);
    const untouched = fingerprint(draft) === fingerprint(base);
    if (saved?.id !== draft?.id || untouched || fingerprint(saved) === fingerprint(draft)) setState(saved);
  }
  const dirty = draft !== null && fingerprint(draft) !== fingerprint(saved);
  useEffect(() => {
    useStore.setState({ guard: () => dirty });
    return () => useStore.setState({ guard: null });
  }, [dirty]);

  // The newest draft for code that had to wait, such as saving right after a password was typed.
  const latest = useRef(draft);
  useLayoutEffect(() => {
    latest.current = draft;
  }, [draft]);
  const setDraft = useCallback((next: T | ((d: T) => T)) => {
    const value = typeof next === 'function' ? next(latest.current!) : next;
    latest.current = value;
    setState(value);
  }, []);
  return { draft, setDraft, dirty, latest };
}
