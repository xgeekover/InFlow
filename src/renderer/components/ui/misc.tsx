import { Dialog as D, Switch as Sw, Tabs as T } from 'radix-ui';
import { type ComponentProps, type ReactNode, useId } from 'react';
import { cn } from '@/lib/utils.ts';

export function Field({
  label,
  hint,
  error,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  children: (id: string) => ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <div className={cn('grid content-start gap-1', className)}>
      <label htmlFor={id} className="font-medium text-muted-foreground text-xs">
        {label}
      </label>
      {children(id)}
      {error ? (
        <p className="text-bad text-xs">{error}</p>
      ) : hint ? (
        <p className="text-muted-foreground text-xs">{hint}</p>
      ) : null}
    </div>
  );
}

export function Toggle({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <Sw.Root
        id={id}
        checked={checked}
        onCheckedChange={onChange}
        disabled={disabled}
        className="h-[18px] w-8 shrink-0 rounded-full border bg-muted outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-primary"
      >
        <Sw.Thumb className="block size-3.5 translate-x-px rounded-full bg-surface shadow transition-transform data-[state=checked]:translate-x-[15px]" />
      </Sw.Root>
      <label htmlFor={id} className="text-sm">
        {label}
      </label>
    </div>
  );
}

export function Tabs({
  value,
  onChange,
  tabs,
  children,
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  tabs: { value: string; label: ReactNode }[];
  children: ReactNode;
  className?: string;
}) {
  return (
    <T.Root value={value} onValueChange={onChange} className={cn('flex min-h-0 flex-col', className)}>
      <T.List className="flex shrink-0 gap-4 border-b px-4">
        {tabs.map((t) => (
          <T.Trigger
            key={t.value}
            value={t.value}
            className="-mb-px border-transparent border-b-2 py-2 text-muted-foreground text-sm outline-none hover:text-foreground focus-visible:text-foreground focus-visible:underline data-[state=active]:border-primary data-[state=active]:font-medium data-[state=active]:text-foreground"
          >
            {t.label}
          </T.Trigger>
        ))}
      </T.List>
      {children}
    </T.Root>
  );
}
export const TabPanel = ({ className, ...props }: ComponentProps<typeof T.Content>) => (
  <T.Content className={cn('min-h-0 flex-1 outline-none', className)} {...props} />
);

export function Dialog({
  open,
  onClose,
  title,
  children,
  footer,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  return (
    <D.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-40 bg-black/45" />
        <D.Content
          aria-describedby={undefined}
          className={cn(
            'fixed top-1/2 left-1/2 z-50 grid max-h-[85vh] w-[min(92vw,30rem)] -translate-x-1/2 -translate-y-1/2 gap-4 overflow-auto rounded-lg border bg-surface p-5 shadow-xl outline-none',
            wide && 'w-[min(94vw,52rem)]',
          )}
        >
          <D.Title className="font-semibold text-base">{title}</D.Title>
          <div className="min-w-0 text-sm">{children}</div>
          {footer && <div className="flex justify-end gap-2">{footer}</div>}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

export function Section({
  title,
  action,
  children,
  className,
}: {
  title: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('grid gap-3 border-t pt-4 first:border-t-0 first:pt-0', className)}>
      <div className="flex min-h-7 items-center justify-between gap-2">
        <h3 className="font-semibold text-sm">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

const TONES = {
  ok: 'text-ok bg-ok/12',
  bad: 'text-bad bg-bad/12',
  warn: 'text-warn bg-warn/14',
  busy: 'text-busy bg-busy/12',
  plain: 'text-muted-foreground bg-muted',
  primary: 'text-primary bg-primary/12',
};
export type Tone = keyof typeof TONES;
export function Badge({
  tone = 'plain',
  className,
  children,
}: {
  tone?: Tone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 font-medium text-xs',
        TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}
export function Empty({ children }: { children: ReactNode }) {
  return <div className="grid h-full place-items-center p-8 text-center text-muted-foreground">{children}</div>;
}
