import { Ban, Check, CircleSlash, Clock, LoaderCircle, SkipForward, X } from 'lucide-react';
import { useLocale } from '@/i18n/index.tsx';
import type { RunStatus, StepStatus } from '../../shared/model.ts';
import { Badge, type Tone } from './ui/misc.tsx';

const LOOK: Record<RunStatus | StepStatus, [Tone, typeof Check]> = {
  queued: ['plain', Clock],
  running: ['busy', LoaderCircle],
  passed: ['ok', Check],
  failed: ['bad', X],
  cancelled: ['plain', Ban],
  aborted: ['warn', CircleSlash],
  skipped: ['plain', SkipForward],
};
export function RunBadge({ status }: { status: RunStatus | StepStatus }) {
  const { t } = useLocale();
  const [tone, Icon] = LOOK[status];
  return (
    <Badge tone={tone}>
      <Icon className={status === 'running' ? 'size-3 animate-spin' : 'size-3'} />
      {t.runs.status[status]}
    </Badge>
  );
}
