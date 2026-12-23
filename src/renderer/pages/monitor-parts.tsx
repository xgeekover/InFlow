import { cn } from '@/lib/utils.ts';

export const TABLE =
  'w-full text-sm tabular-nums [&_td]:py-1.5 [&_td]:pr-6 [&_th]:py-1.5 [&_th]:pr-6 [&_th]:text-left [&_th]:font-medium [&_th]:text-muted-foreground [&_th]:text-xs [&_tbody>tr:last-child]:border-b-0 [&_td]:whitespace-nowrap [&_th]:whitespace-nowrap [&_th]:align-bottom [&_tr]:border-b';

export function Tile({ label, value, note, tone }: { label: string; value: number; note: string; tone?: 'bad' }) {
  return (
    <div className="min-w-0 rounded-lg border bg-surface px-3 py-3 @3xl:px-4">
      <div className="text-muted-foreground text-xs">{label}</div>
      <div className={cn('font-semibold text-2xl tabular-nums leading-tight', tone === 'bad' && 'text-bad')}>
        {value.toLocaleString()}
      </div>
      <div className="text-muted-foreground text-xs tabular-nums">{note}</div>
    </div>
  );
}
