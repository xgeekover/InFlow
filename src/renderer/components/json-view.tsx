import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { useLocale } from '@/i18n/index.tsx';
import { cn, pretty } from '@/lib/utils.ts';
import { Button } from './ui/button.tsx';

export function JsonView({ value, className }: { value: unknown; className?: string }) {
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);
  const text = pretty(value) ?? '';
  return (
    <div className={cn('group relative rounded-md border bg-muted/50', className)}>
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap p-2.5 font-mono text-xs leading-5">
        {text === '' || text === 'null' ? '—' : text}
      </pre>
      <Button
        size="iconSm"
        variant="outline"
        aria-label={t.common.copy}
        className="absolute top-1.5 right-1.5 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
        onClick={() => {
          void navigator.clipboard.writeText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? <Check /> : <Copy />}
      </Button>
    </div>
  );
}
