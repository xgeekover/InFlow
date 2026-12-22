import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils.ts';

const base =
  'w-full rounded-md border bg-surface px-2.5 text-sm outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50 aria-invalid:border-bad';

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input spellCheck={false} className={cn(base, 'h-8', className)} {...props} />;
}
export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      spellCheck={false}
      className={cn(base, 'min-h-16 resize-y py-1.5 font-mono text-xs leading-5', className)}
      {...props}
    />
  );
}
