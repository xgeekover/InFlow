import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { History, Inbox, ListEnd, Play, RotateCcw, Square, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Confirm } from '@/components/confirm.tsx';
import { JsonView } from '@/components/json-view.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Badge, Dialog, Empty, Field, type Tone } from '@/components/ui/misc.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { useAct, useErrorText } from '@/lib/queries.ts';
import { toast, useStore } from '@/lib/store.ts';
import type { StreamStatus } from '../../../shared/ipc.ts';
import { metricLabel, metricValue } from '../../../shared/metric-names.ts';
import type { FlowNode } from '../../../shared/model.ts';

const TONE: Record<StreamStatus['state'], Tone> = {
  starting: 'busy',
  running: 'ok',
  waiting: 'warn',
  draining: 'busy',
  stopped: 'plain',
  failed: 'bad',
  restarting: 'warn',
};
export function StreamBadge({ state }: { state: StreamStatus['state'] }) {
  const { t } = useLocale();
  return <Badge tone={TONE[state]}>{t.monitor.state[state]}</Badge>;
}
export const useStream = (id: string) => useStore((s) => s.monitor?.streams.find((x) => x.pipelineId === id) ?? null);

/** Buttons of the toolbar that start, stop and replay a stream. */
export function StreamControls({
  id,
  disabled,
  nodes,
  beforeStart,
}: {
  id: string;
  disabled: boolean;
  nodes: FlowNode[];
  beforeStart: () => Promise<void>;
}) {
  const { t } = useLocale();
  const d = t.designer;
  const { act, busy } = useAct();
  const stream = useStream(id);
  const [dialog, setDialog] = useState<'replay' | 'dlq' | null>(null);
  const start = (sinceTs: number | null) =>
    act(async () => {
      await beforeStart();
      await call('pipeline.start', { pipelineId: id, sinceTs });
    });
  return (
    <>
      <Button onClick={() => setDialog('dlq')}>
        <Inbox />
        {d.dlq}
        {stream && stream.counters.dead > 0 && <Badge tone="bad">{stream.counters.dead.toLocaleString()}</Badge>}
      </Button>
      {stream ? (
        <>
          <Button
            disabled={busy || stream.state === 'draining'}
            onClick={() => void act(() => call('pipeline.stop', { pipelineId: id, mode: 'drain' }))}
          >
            <ListEnd />
            {d.drainStream}
          </Button>
          <Button
            variant="danger"
            className="border"
            disabled={busy}
            onClick={() => void act(() => call('pipeline.stop', { pipelineId: id, mode: 'stop' }))}
          >
            <Square />
            {d.stopStream}
          </Button>
        </>
      ) : (
        <>
          <Button disabled={disabled || busy} onClick={() => setDialog('replay')}>
            <History />
            {d.replay}
          </Button>
          <Button variant="primary" disabled={disabled || busy} onClick={() => void start(null)}>
            <Play />
            {d.startStream}
          </Button>
        </>
      )}
      {dialog === 'replay' && (
        <Replay
          onClose={() => setDialog(null)}
          onStart={(ts) => {
            setDialog(null);
            void start(ts);
          }}
        />
      )}
      {dialog === 'dlq' && <DeadLetters id={id} nodes={nodes} onClose={() => setDialog(null)} />}
    </>
  );
}

const local = (ts: number) => {
  const d = new Date(ts - new Date(ts).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 19);
};
function Replay({ onClose, onStart }: { onClose: () => void; onStart: (ts: number) => void }) {
  const { t } = useLocale();
  const d = t.designer;
  const [from, setFrom] = useState(() => local(Date.now() - 3_600_000));
  const ts = new Date(from).getTime();
  return (
    <Dialog
      open
      onClose={onClose}
      title={d.replay}
      footer={
        <>
          <Button onClick={onClose}>{t.common.cancel}</Button>
          <Button variant="primary" disabled={!Number.isFinite(ts)} onClick={() => onStart(ts)}>
            {d.startStream}
          </Button>
        </>
      }
    >
      <Field label={d.replayFrom} hint={d.replayHelp}>
        {(id) => (
          <Input id={id} type="datetime-local" step={1} value={from} onChange={(e) => setFrom(e.target.value)} />
        )}
      </Field>
    </Dialog>
  );
}

const PAGE = 50;
function DeadLetters({ id, nodes, onClose }: { id: string; nodes: FlowNode[]; onClose: () => void }) {
  const { t, lang } = useLocale();
  const d = t.designer;
  const client = useQueryClient();
  const errorText = useErrorText();
  const [text, setText] = useState('');
  const [page, setPage] = useState(0);
  const [asking, setAsking] = useState(false);
  const { data } = useQuery({
    queryKey: ['dlq', id, text, page],
    queryFn: () => call('dlq.list', { pipelineId: id, text, limit: PAGE, offset: page * PAGE }),
    placeholderData: keepPreviousData,
    refetchInterval: 2000,
  });
  const act = async (what: 'dlq.retry' | 'dlq.remove', ids: number[] | null) => {
    try {
      await call(what, { pipelineId: id, ids });
      await client.invalidateQueries({ queryKey: ['dlq', id] });
    } catch (e) {
      toast('bad', errorText(e));
    }
  };
  const total = data?.total ?? 0;
  const nameOf = (nodeId: string) => {
    const n = nodes.find((x) => x.id === nodeId);
    return n ? n.label || t.node[n.kind] : nodeId;
  };
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={`${d.dlq} ${total.toLocaleString()}`}
      footer={
        <>
          {total > PAGE && (
            <div className="mr-auto flex items-center gap-2">
              <Button disabled={page === 0} onClick={() => setPage(page - 1)}>
                {t.common.previous}
              </Button>
              <span className="text-muted-foreground text-xs tabular-nums">
                {page + 1} / {Math.ceil(total / PAGE)}
              </span>
              <Button disabled={(page + 1) * PAGE >= total} onClick={() => setPage(page + 1)}>
                {t.common.next}
              </Button>
            </div>
          )}
          <Button variant="danger" className="border" disabled={total === 0} onClick={() => setAsking(true)}>
            {d.dlqRemoveAll}
          </Button>
          <Button variant="primary" disabled={total === 0} onClick={() => void act('dlq.retry', null)}>
            {d.dlqRetryAll}
          </Button>
        </>
      }
    >
      <div className="grid gap-3" data-testid="dlq">
        <Input
          aria-label={t.common.search}
          placeholder={t.common.search}
          className="w-full max-w-96"
          maxLength={200}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setPage(0);
          }}
        />
        {data?.items.length === 0 && <Empty>{d.dlqEmpty}</Empty>}
        {data?.items.map((x) => (
          <details key={x.id} className="rounded-md border">
            <summary className="flex cursor-pointer items-center gap-3 px-3 py-2 text-xs">
              <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                {new Date(x.ts).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'medium' })}
              </span>
              <span className="shrink-0 font-medium">{nameOf(x.nodeId)}</span>
              <span className="min-w-0 flex-1 truncate text-bad">{x.error}</span>
              {x.status === 'dead' ? (
                <>
                  <Button
                    size="iconSm"
                    variant="ghost"
                    aria-label={t.common.retry}
                    title={t.common.retry}
                    onClick={() => void act('dlq.retry', [x.id])}
                  >
                    <RotateCcw />
                  </Button>
                  <Button
                    size="iconSm"
                    variant="danger"
                    aria-label={t.common.remove}
                    title={t.common.remove}
                    onClick={() => void act('dlq.remove', [x.id])}
                  >
                    <Trash2 />
                  </Button>
                </>
              ) : (
                <Badge tone="busy">{d.dlqWaiting}</Badge>
              )}
            </summary>
            <div className="grid gap-2 border-t bg-background p-3">
              <p className="break-words text-xs">{x.error}</p>
              <p className="font-mono text-muted-foreground text-xs">
                {t.runs.attempts} {x.attempts} · {x.correlationId} · {x.address}
              </p>
              <JsonView value={x.payload} />
            </div>
          </details>
        ))}
      </div>
      <Confirm
        open={asking}
        onClose={() => setAsking(false)}
        title={d.dlqRemoveAll}
        text={d.dlqConfirm}
        action={d.dlqRemoveAll}
        onConfirm={() => {
          setAsking(false);
          void act('dlq.remove', null);
        }}
      />
    </Dialog>
  );
}

/** The figures of a stream over the canvas. */
export function StreamLine({ id }: { id: string }) {
  const { lang } = useLocale();
  const s = useStream(id);
  const problem = useStore((x) => x.problems[id]);
  if (!s)
    return problem ? (
      <p className="rounded-md border border-bad bg-surface px-2.5 py-1.5 text-bad text-xs shadow-sm">{problem}</p>
    ) : null;
  const figures: [string, number][] = [
    ['perSecond', s.perSecond],
    ['lag', s.lag],
    ['p95', s.p95],
    ['delivered', s.counters.delivered],
    ['dead', s.counters.dead],
  ];
  return (
    <div
      data-testid="stream-state"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border bg-surface px-2.5 py-1 text-xs shadow-sm"
    >
      <StreamBadge state={s.state} />
      {figures.map(([k, v]) => (
        <span key={k} className="tabular-nums" data-testid={`figure-${k}`}>
          <span className="text-muted-foreground">{metricLabel(k, lang)}</span> {metricValue(k, v)}
        </span>
      ))}
      {s.reason && (
        <span className="max-w-80 truncate text-warn" title={s.reason}>
          {s.reason}
        </span>
      )}
    </div>
  );
}
