import { Plus, X } from 'lucide-react';
import { useState } from 'react';
import { useLocale } from '@/i18n/index.tsx';
import { Button } from './ui/button.tsx';
import { Input } from './ui/input.tsx';

/** Edits a record as rows, so a half-typed or repeated name does not lose the others. */
export function KeyValues({
  value,
  onChange,
  keyPlaceholder,
  valuePlaceholder,
}: {
  value: Record<string, string>;
  onChange: (v: Record<string, string>) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
}) {
  const { t } = useLocale();
  const [rows, setRows] = useState<[string, string][]>(() => Object.entries(value));
  const [seen, setSeen] = useState(value);
  // Follow changes made elsewhere (another item, undo) but not the echo of our own.
  if (seen !== value) {
    setSeen(value);
    if (JSON.stringify(Object.fromEntries(rows.filter(([k]) => k))) !== JSON.stringify(value))
      setRows(Object.entries(value));
  }
  const update = (next: [string, string][]) => {
    setRows(next);
    onChange(Object.fromEntries(next.filter(([k]) => k.trim() !== '')));
  };
  return (
    <div className="grid gap-1.5">
      {rows.map(([k, v], i) => (
        // Rows have no identity of their own; the position is what the user sees.
        <div key={i} className="flex gap-1.5">
          <Input
            aria-label={t.common.key}
            placeholder={keyPlaceholder ?? t.common.key}
            value={k}
            onChange={(e) => update(rows.with(i, [e.target.value, v]))}
            className="w-2/5"
          />
          <Input
            aria-label={t.common.value}
            placeholder={valuePlaceholder ?? t.common.value}
            value={v}
            onChange={(e) => update(rows.with(i, [k, e.target.value]))}
          />
          <Button size="icon" variant="ghost" aria-label={t.common.remove} onClick={() => update(rows.toSpliced(i, 1))}>
            <X />
          </Button>
        </div>
      ))}
      <Button size="sm" variant="ghost" className="justify-self-start" onClick={() => setRows([...rows, ['', '']])}>
        <Plus />
        {t.common.add}
      </Button>
    </div>
  );
}
