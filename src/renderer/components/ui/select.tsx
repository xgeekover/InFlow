import { Check, ChevronDown } from 'lucide-react';
import { Select as S } from 'radix-ui';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils.ts';

export interface Option {
  value: string;
  label: ReactNode;
}
/** Radix does not allow an empty value, so "nothing" travels under another name. */
const NOTHING = '__none__';

export function Select({
  value,
  onChange,
  options,
  placeholder,
  id,
  className,
  disabled,
  'aria-label': ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  options: Option[];
  placeholder?: string;
  id?: string;
  className?: string;
  disabled?: boolean;
  'aria-label'?: string;
}) {
  const hasEmpty = options.some((o) => o.value === '');
  return (
    <S.Root
      value={value === '' ? (hasEmpty ? NOTHING : '') : value}
      onValueChange={(v) => onChange(v === NOTHING ? '' : v)}
      disabled={disabled}
    >
      <S.Trigger
        id={id}
        aria-label={ariaLabel}
        className={cn(
          'flex h-8 w-full items-center justify-between gap-2 rounded-md border bg-surface px-2.5 text-left text-sm outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50 data-[placeholder]:text-muted-foreground [&>span]:truncate',
          className,
        )}
      >
        <S.Value placeholder={placeholder} />
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
      </S.Trigger>
      <S.Portal>
        <S.Content
          position="popper"
          sideOffset={4}
          className="z-50 max-h-80 min-w-(--radix-select-trigger-width) overflow-hidden rounded-md border bg-surface shadow-lg"
        >
          <S.Viewport className="p-1">
            {options.map((o) => (
              <S.Item
                key={o.value}
                value={o.value === '' ? NOTHING : o.value}
                className="relative flex items-center rounded py-1.5 pr-3 pl-7 text-sm outline-none data-[highlighted]:bg-muted"
              >
                <S.ItemIndicator className="absolute left-2">
                  <Check className="size-3.5" />
                </S.ItemIndicator>
                <S.ItemText>{o.label}</S.ItemText>
              </S.Item>
            ))}
          </S.Viewport>
        </S.Content>
      </S.Portal>
    </S.Root>
  );
}
