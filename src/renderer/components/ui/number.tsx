import { useState } from 'react';
import { Input } from './input.tsx';

/** Lets the user type freely and reports only values inside the range. */
export function NumberInput({
  id,
  value,
  onChange,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
  integer = true,
  nullable,
  ...rest
}: {
  id?: string;
  value: number | null;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  integer?: boolean;
  /** Called instead of onChange when the box is emptied. */
  nullable?: () => void;
  className?: string;
  'aria-label'?: string;
}) {
  const [text, setText] = useState(value === null ? '' : String(value));
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    if (value === null ? text !== '' : Number(text) !== value || text === '')
      setText(value === null ? '' : String(value));
  }
  const parse = (s: string) => {
    const n = Number(s);
    return s.trim() !== '' && Number.isFinite(n) && n >= min && n <= max && (!integer || Number.isInteger(n))
      ? n
      : null;
  };
  const invalid = text === '' ? !nullable : parse(text) === null;
  return (
    <Input
      {...rest}
      id={id}
      inputMode="decimal"
      value={text}
      aria-invalid={invalid}
      onChange={(e) => {
        const next = e.target.value;
        setText(next);
        if (next === '' && nullable) return nullable();
        const n = parse(next);
        if (n !== null) onChange(n);
      }}
      // An impossible value goes back to the last good one instead of being saved.
      onBlur={() => invalid && setText(value === null ? '' : String(value))}
    />
  );
}
