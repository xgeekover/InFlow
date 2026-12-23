import type { ReactNode } from 'react';
import { cn } from '@/lib/utils.ts';

/** A list on the left, what is selected on the right. Used by every definition page. */
export function MasterDetail({
  title,
  actions,
  list,
  children,
}: {
  title: string;
  actions?: ReactNode;
  list: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid h-full grid-cols-[clamp(13rem,18vw,20rem)_minmax(0,1fr)]">
      <aside className="flex min-h-0 flex-col border-r bg-surface">
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b pr-2 pl-4">
          <h2 className="min-w-0 truncate font-semibold" title={title}>
            {title}
          </h2>
          <div className="flex shrink-0">{actions}</div>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-2">{list}</div>
      </aside>
      <div className="min-h-0 min-w-0 overflow-auto">{children}</div>
    </div>
  );
}

export function ListItem({
  active,
  onClick,
  children,
  className,
  ...rest
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  className?: string;
  'data-testid'?: string;
}) {
  return (
    <button
      type="button"
      aria-current={active}
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring',
        active && 'bg-primary/12 font-medium text-primary hover:bg-primary/16',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

/** Header of the right side: name, unsaved mark and the actions for the item. */
export function DetailHeader({
  title,
  dirty,
  unsavedLabel,
  children,
}: {
  title: ReactNode;
  dirty?: boolean;
  unsavedLabel?: string;
  children: ReactNode;
}) {
  return (
    <div className="sticky top-0 z-10 flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1.5 border-b bg-background/95 px-4 py-1.5">
      <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-2 font-semibold">
        <span className="min-w-0 truncate">{title}</span>
        {dirty && <span className="shrink-0 whitespace-nowrap font-normal text-warn text-xs">{unsavedLabel}</span>}
      </div>
      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">{children}</div>
    </div>
  );
}
