import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDownLeft, ArrowUpRight } from 'lucide-react';
import { useRef, useState } from 'react';
import { useLocale } from '@/i18n/index.tsx';
import { clock, cn, duration, pretty, size } from '@/lib/utils.ts';
import type { TraceRow } from '../../shared/ipc.ts';
import { JsonView } from './json-view.tsx';
import { Badge } from './ui/misc.tsx';

const COLUMNS =
  'grid grid-cols-[6rem_minmax(5rem,1fr)_1rem_minmax(5rem,1.2fr)_minmax(6rem,1.6fr)] items-center gap-2 px-3 @3xl:grid-cols-[6.5rem_minmax(7rem,0.8fr)_1.25rem_minmax(7rem,1fr)_4.5rem_minmax(9rem,2fr)_5rem]';
/** Read in the message itself where the list has no room for it. */
const WIDE = 'hidden @3xl:block';

/** Only the visible rows exist in the page, so a run with many messages stays quick. */
export function MessageList({
  messages,
  nameOf,
  className,
}: {
  messages: TraceRow[];
  nameOf?: (channelId: string) => string;
  className?: string;
}) {
  const { t } = useLocale();
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<number | null>(null);
  const rows = useVirtualizer({
    count: messages.length,
    getScrollElement: () => box.current,
    estimateSize: () => 32,
    overscan: 12,
    getItemKey: (i) => messages[i]!.seq,
  });
  const shown = messages.find((m) => m.seq === open);
  return (
    <div className={cn('@container grid gap-3', className)}>
      <div className="overflow-hidden rounded-md border bg-surface">
        <div className={cn(COLUMNS, 'h-8 border-b bg-muted/60 text-muted-foreground text-xs')}>
          <span>{t.runs.time}</span>
          <span>{nameOf ? t.form.channel : t.runs.side}</span>
          <span />
          <span>{t.runs.address}</span>
          <span className={WIDE}>{t.form.status}</span>
          <span>{t.runs.payload}</span>
          <span className={cn(WIDE, 'text-right')}>{t.runs.duration}</span>
        </div>
        <div ref={box} className="max-h-[max(16rem,calc(100vh-20rem))] overflow-auto" data-testid="messages">
          <div style={{ height: rows.getTotalSize(), position: 'relative' }}>
            {rows.getVirtualItems().map((v) => {
              const m = messages[v.index]!;
              const Icon = m.direction === 'in' ? ArrowDownLeft : ArrowUpRight;
              return (
                <button
                  key={v.key}
                  type="button"
                  aria-expanded={open === m.seq}
                  onClick={() => setOpen(open === m.seq ? null : m.seq)}
                  className={cn(
                    COLUMNS,
                    'absolute top-0 left-0 h-8 w-full text-left text-xs outline-none hover:bg-muted/60 focus-visible:bg-muted',
                    open === m.seq && 'bg-primary/10',
                  )}
                  style={{ transform: `translateY(${v.start}px)` }}
                >
                  <span className="font-mono tabular-nums">{clock(m.ts)}</span>
                  <span className="truncate">
                    {nameOf ? `${nameOf(m.channelId)} · ${t.runs[m.side]}` : t.runs[m.side]}
                  </span>
                  <Icon
                    aria-label={t.runs[m.direction]}
                    className={cn('size-3.5', m.direction === 'in' ? 'text-busy' : 'text-primary')}
                  />
                  <span className="truncate font-mono">{m.address || m.operation}</span>
                  <span className={cn('truncate font-mono', WIDE, m.error && 'text-bad')}>{m.status}</span>
                  <span className="flex min-w-0 items-center gap-1.5">
                    {m.faults.length > 0 && (
                      <Badge tone="bad">{m.faults.map((f) => t.fault[f as 'delay'] ?? f).join(', ')}</Badge>
                    )}
                    <span className={cn('truncate font-mono', m.error ? 'text-bad' : 'text-muted-foreground')}>
                      {m.error || pretty(m.payload)?.replace(/\s+/g, ' ')}
                    </span>
                  </span>
                  <span className={cn(WIDE, 'text-right font-mono tabular-nums')}>
                    {m.durationMs > 0 ? duration(m.durationMs) : ''}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
      {shown && <MessageDetail message={shown} />}
    </div>
  );
}

export function MessageDetail({ message: m }: { message: TraceRow }) {
  return (
    <div className="grid gap-2 rounded-md border bg-surface p-3 text-sm" data-testid="message-detail">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        <span className="font-medium font-mono">
          {m.operation} {m.address}
        </span>
        {m.correlationId && <span className="font-mono text-muted-foreground">{m.correlationId}</span>}
        {m.status && <span className="font-mono">{m.status}</span>}
        {m.durationMs > 0 && <span className="text-muted-foreground">{duration(m.durationMs)}</span>}
        <span className="text-muted-foreground">{size(m.size)}</span>
        {m.error && <span className="text-bad">{m.error}</span>}
      </div>
      {Object.keys(m.headers).length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 font-mono text-xs">
          {Object.entries(m.headers).map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="break-all">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <JsonView value={m.payload} />
    </div>
  );
}
