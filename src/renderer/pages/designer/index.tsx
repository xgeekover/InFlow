import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Background,
  BackgroundVariant,
  type Connection,
  Controls,
  type Edge,
  MarkerType,
  MiniMap,
  type NodeChangeset,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
} from '@xyflow/react';
import {
  AlignVerticalSpaceAround,
  CircleAlert,
  CircleCheck,
  Copy,
  Play,
  Plus,
  Redo2,
  Save,
  Sparkles,
  Square,
  Trash2,
  Undo2,
} from 'lucide-react';
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { ConfirmRemove } from '@/components/confirm.tsx';
import { RunBadge } from '@/components/run-badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Badge, Empty } from '@/components/ui/misc.tsx';
import { Select } from '@/components/ui/select.tsx';
import { Welcome } from '@/components/welcome.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { ApiError, call } from '@/lib/api.ts';
import { type Defs, useDefinitions } from '@/lib/definitions.ts';
import { fingerprint } from '@/lib/draft.ts';
import { useEntities, useErrorText, useSave, useSettings } from '@/lib/queries.ts';
import { claimRun, leave, type OpenKind, openRun, type RunView, show, toast, useRunOf, useStore } from '@/lib/store.ts';
import { cn, duration, newId } from '@/lib/utils.ts';
import type { GraphIssue } from '../../../core/graph.ts';
import { EMPTY_ENVIRONMENT } from '../../../shared/defaults.ts';
import type { RequestInput } from '../../../shared/ipc.ts';
import type { Channel, FlowNode, GraphType, NodeKind } from '../../../shared/model.ts';
import { AiDraft } from './ai-draft.tsx';
import { BackEdge } from './back-edge.tsx';
import { useDetail } from './detail.ts';
import {
  addNode,
  connect,
  duplicateNodes,
  emptyPipeline,
  emptyScenario,
  emptyWorkflow,
  type Flow,
  makeNode,
  removeParts,
  useFlowEditor,
} from './editor.ts';
import { Inspector } from './inspector.tsx';
import { autoLayout } from './layout.ts';
import { DRAG_TYPE, Palette } from './palette.tsx';
import { FlowProperties, parseInput } from './properties.tsx';
import { StepNode, type StepNodeType } from './step-node.tsx';
import { StreamControls, StreamLine, useStream } from './stream-controls.tsx';

const NO_ISSUES: GraphIssue[] = [];
/** Leaves room for the status line at the top. */
const FIT = { maxZoom: 1, padding: { top: '56px', bottom: '24px', left: '24px', right: '24px' } } as const;
const nodeTypes = { step: StepNode };
const edgeTypes = { back: BackEdge };
const NEEDS_CHANNEL: NodeKind[] = ['action', 'expect', 'fault', 'verify', 'source', 'sink'];

const TYPES = {
  scenario: { kind: 'scenarios', empty: emptyScenario, list: 'scenarios', fresh: 'newName' },
  workflow: { kind: 'workflows', empty: emptyWorkflow, list: 'workflows', fresh: 'newWorkflow' },
  pipeline: { kind: 'pipelines', empty: emptyPipeline, list: 'pipelines', fresh: 'newPipeline' },
} as const satisfies Record<GraphType, { kind: OpenKind; empty: (name: string) => Flow; list: string; fresh: string }>;

export const DesignerPage = () => <FlowPage key="scenario" type="scenario" />;
export const WorkflowPage = () => <FlowPage key="workflow" type="workflow" />;
export const PipelinePage = () => <FlowPage key="pipeline" type="pipeline" />;

function FlowPage({ type }: { type: GraphType }) {
  const { t } = useLocale();
  const { kind, empty, fresh } = TYPES[type];
  const { items, loaded } = useEntities(kind);
  const flows: Flow[] = items;
  const defs = useDefinitions();
  const open = useStore((s) => s.open[kind]);
  const save = useSave();
  const saved = flows.find((s) => s.id === open) ?? flows[0];

  const create = async () => {
    const s = empty(t.designer[fresh]);
    if (type === 'scenario' && defs.environments.length === 0)
      await save.mutateAsync({ kind: 'environments', value: EMPTY_ENVIRONMENT, quiet: true });
    await save.mutateAsync({ kind, value: s, quiet: true });
    show(kind, s.id);
  };
  if (!loaded) return <Empty>{t.common.loading}</Empty>;
  if (!saved)
    return <Welcome sample={defs.systems.length === 0} action={t.designer[fresh]} onCreate={() => void create()} />;
  return (
    <ReactFlowProvider>
      <Editor
        key={saved.id}
        type={type}
        saved={saved}
        flows={flows}
        defs={defs}
        onCreate={() => leave(() => void create())}
      />
    </ReactFlowProvider>
  );
}

function Editor({
  type,
  saved,
  flows,
  defs,
  onCreate,
}: {
  type: GraphType;
  saved: Flow;
  flows: Flow[];
  defs: Defs;
  onCreate: () => void;
}) {
  const { t } = useLocale();
  const { kind, list } = TYPES[type];
  const editor = useFlowEditor<Flow>(saved);
  const { flow: value, change, undo, redo } = editor;
  const [selected, setSelected] = useState<{ nodes: string[]; edges: string[] }>({ nodes: [], edges: [] });
  const [dialog, setDialog] = useState<'remove' | 'ai' | null>(null);
  const flow = useReactFlow();
  const measured = useNodesInitialized();
  useEffect(() => {
    if (measured) void flow.fitView(FIT);
  }, [measured, flow]);
  const client = useQueryClient();
  const save = useSave();
  const errorText = useErrorText();
  const settings = useSettings();
  const chosenEnvironment = useStore((s) => s.environmentId);
  const ownEnvironment = 'environmentId' in value ? value.environmentId : null;
  const environment =
    type !== 'scenario'
      ? defs.environments.find((e) => e.id === ownEnvironment)
      : (defs.environments.find((e) => e.id === chosenEnvironment) ??
        defs.environments.find((e) => e.mode === 'simulation') ??
        defs.environments[0]);
  const mine = useRunOf(saved.id);
  const running = mine?.status === 'running' || mine?.status === 'queued';
  const watched = type === 'workflow' && running ? mine.runId : null;
  useEffect(() => {
    if (!watched) return;
    void call('run.watch', { runId: watched });
    return () => void call('run.watch', { runId: null });
  }, [watched]);
  const stream = useStream(saved.id);
  const queues = stream?.queues;
  const [input, setInputState] = useState(() => localStorage.getItem(`input:${saved.id}`) ?? '');
  const setInput = (text: string) => {
    localStorage.setItem(`input:${saved.id}`, text);
    setInputState(text);
  };
  const canvas = useRef<HTMLDivElement>(null);
  const lastChannel = useRef<string | null>(null);
  const detail = useDetail(defs);

  const dirty = useMemo(() => fingerprint(value) !== fingerprint(saved), [value, saved]);
  useEffect(() => {
    useStore.setState({ guard: () => dirty });
    return () => useStore.setState({ guard: null });
  }, [dirty]);

  // Checked by the engine itself, so the screen and a run never disagree.
  const names = [useEntities('workflows').items, useEntities('pipelines').items].map((x) => x.map((i) => i.id).join());
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), 250);
    return () => clearTimeout(timer);
  }, [value]);
  const { data: issues = NO_ISSUES } = useQuery({
    // Refetched when a definition changes because `defs` is part of what is checked.
    queryKey: ['validate', type, settled, environment, defs.channels, defs.schemas, defs.mappings, names],
    queryFn: () =>
      call('flow.validate', {
        type,
        value: settled,
        environmentId: environment?.id ?? null,
      } as RequestInput<'flow.validate'>),
    placeholderData: (previous) => previous,
    gcTime: 0,
  });
  const errors = issues.filter((i) => i.severity === 'error').length;

  // React Flow keeps positions while dragging; the value gets them when the drag ends.
  const build = useCallback(
    (): StepNodeType[] =>
      value.graph.nodes.map((n) => {
        const own = issues.filter((i) => i.nodeId === n.id);
        return {
          id: n.id,
          type: 'step',
          position: { x: n.x, y: n.y },
          selected: selected.nodes.includes(n.id),
          data: {
            node: n,
            detail: detail(n),
            issue: own.some((i) => i.severity === 'error') ? 'error' : own.length > 0 ? 'warning' : null,
            progress: mine?.nodes[n.id] ?? null,
            queue: queues?.[n.id] ?? null,
          },
        };
      }),
    [value, issues, selected.nodes, detail, mine, queues],
  );
  const [nodes, setNodes] = useState<StepNodeType[]>(build);
  const dragging = useRef(false);
  useEffect(() => {
    if (dragging.current) return;
    // Keep what React Flow measured, or it would hide the nodes until it measured them again.
    setNodes((old) => {
      const measured = new Map(old.map((n) => [n.id, n.measured]));
      return build().map((n) => ({ ...n, measured: measured.get(n.id) }));
    });
  }, [value, issues, selected.nodes, mine, queues, defs.channels, defs.mappings, names.join(), t]);
  const edges = useMemo<Edge[]>(() => {
    const heights = new Map(value.graph.nodes.map((n) => [n.id, n.y]));
    return value.graph.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.handle,
      selected: selected.edges.includes(e.id),
      type: (heights.get(e.target) ?? 0) <= (heights.get(e.source) ?? 0) ? 'back' : 'smoothstep',
      pathOptions: { offset: 14, borderRadius: 6 },
      animated: (mine?.nodes[e.target]?.running ?? 0) > 0 || stream?.state === 'running',
      ...(e.handle === 'error' ? { style: { stroke: 'var(--bad)' } } : {}),
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
    }));
  }, [value.graph, selected.edges, mine, stream?.state]);

  const onNodesChange = (changes: NodeChangeset<StepNodeType>) => {
    setNodes((current) => changes.applyTo(current));
    const picked = changes.getByType('select');
    if (picked.length > 0)
      setSelected((s) => {
        const next = new Set(s.nodes);
        for (const c of picked) c.selected ? next.add(c.id) : next.delete(c.id);
        return { ...s, nodes: [...next] };
      });
    const moved = changes.getByType('position');
    if (moved.length === 0) return;
    dragging.current = moved.some((c) => c.dragging);
    if (dragging.current) return;
    const at = new Map(moved.flatMap((c) => (c.position ? [[c.id, c.position] as const] : [])));
    change((s) => {
      const changed = s.graph.nodes.some((n) => at.has(n.id) && (at.get(n.id)!.x !== n.x || at.get(n.id)!.y !== n.y));
      return changed
        ? {
            ...s,
            graph: { ...s.graph, nodes: s.graph.nodes.map((n) => (at.has(n.id) ? { ...n, ...at.get(n.id)! } : n)) },
          }
        : s;
    }, 'move');
  };

  const active = value.graph.nodes.find((n) => n.id === selected.nodes[0] && selected.nodes.length === 1);
  if (active && 'channelId' in active.data) lastChannel.current = active.data.channelId;
  /** The channel of the step before, or the first one the new step can use. */
  const pickChannel = (k: NodeKind) => {
    const fits = (c: Channel) => {
      const m = defs.manifests.find((x) => x.protocol === c.protocol);
      return k === 'source' ? m?.source !== undefined : m?.operations.some((o) => o.actors.includes('peer')) === true;
    };
    const last = defs.channel(lastChannel.current ?? '');
    return last && fits(last) ? last : (defs.channels.find(fits) ?? defs.channels[0]);
  };
  const add = (what: NodeKind, at?: { x: number; y: number }) => {
    const box = canvas.current!.getBoundingClientRect();
    const spot =
      at ??
      (active
        ? { x: active.x, y: active.y + 130 }
        : flow.screenToFlowPosition({ x: box.x + box.width / 2 - 100, y: box.y + box.height / 2 }));
    // Never on top of another node.
    while (value.graph.nodes.some((n) => Math.abs(n.x - spot.x) < 200 && Math.abs(n.y - spot.y) < 80)) spot.x += 260;
    const node = makeNode(what, Math.round(spot.x), Math.round(spot.y), pickChannel(what), defs.manifests);
    change((s) => addNode(s, node, at ? null : (active?.id ?? null)));
    setSelected({ nodes: [node.id], edges: [] });
  };
  const remove = () => {
    change((s) => removeParts(s, selected.nodes, selected.edges));
    setSelected({ nodes: [], edges: [] });
  };
  const duplicate = () => {
    const { next, ids } = duplicateNodes(value, selected.nodes);
    change(() => next);
    setSelected({ nodes: ids, edges: [] });
  };
  const store = async (quiet = false) => {
    if (dirty) await save.mutateAsync({ kind, value, quiet });
  };
  const start = async () => {
    if (type === 'scenario' && !environment) return toast('bad', t.designer.noEnvironment);
    const values = parseInput(input);
    if (type === 'workflow' && values === null) return toast('bad', t.designer.inputInvalid);
    try {
      await store(true);
      const { runId } =
        type === 'workflow'
          ? await call('workflow.start', { workflowId: saved.id, input: values! })
          : await call('run.start', { scenarioId: saved.id, environmentId: environment!.id });
      void claimRun(runId, saved.id);
      void client.invalidateQueries({ queryKey: ['runs'] });
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'invalidInput') toast('bad', errorText(e));
    }
  };
  // On the window, because focus may be nowhere after a dialog or a removed node.
  const shortcuts = useEffectEvent((e: KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey;
    const typing =
      e.target instanceof Element && e.target.closest('input, textarea, [role=dialog], [role=listbox]') !== null;
    const key = e.key.toLowerCase();
    if (mod && key === 's') {
      e.preventDefault();
      void store();
    } else if (typing) return;
    else if (mod && key === 'z') {
      e.preventDefault();
      e.shiftKey ? redo() : undo();
    } else if (mod && key === 'y') {
      e.preventDefault();
      redo();
    } else if (mod && key === 'd' && selected.nodes.length > 0) {
      e.preventDefault();
      duplicate();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      remove();
    }
  });
  useEffect(() => {
    window.addEventListener('keydown', shortcuts);
    return () => window.removeEventListener('keydown', shortcuts);
  }, []);

  return (
    <div className="flex h-full flex-col">
      <div className="@container shrink-0 border-b bg-surface">
        <div className="flex min-h-12 flex-wrap items-center gap-1.5 px-3 py-1.5" data-testid="toolbar">
          <Select
            aria-label={t.designer[list]}
            className="w-auto min-w-40 max-w-96 flex-[1_1_12rem] font-medium"
            value={saved.id}
            onChange={(id) => leave(() => show(kind, id))}
            options={flows.map((s) => ({ value: s.id, label: s.name }))}
          />
          <IconButton label={t.designer[TYPES[type].fresh]} onClick={onCreate}>
            <Plus />
          </IconButton>
          <IconButton
            label={t.designer.copyName}
            onClick={async () => {
              const copy = {
                ...structuredClone(value),
                id: newId(),
                name: `${value.name} (${t.designer.copyName})`.slice(0, 120),
              };
              await save.mutateAsync({ kind, value: copy, quiet: true });
              leave(() => show(kind, copy.id));
            }}
          >
            <Copy />
          </IconButton>
          <IconButton label={t.common.remove} onClick={() => setDialog('remove')}>
            <Trash2 />
          </IconButton>
          {settings?.ai.enabled && (
            <IconButton label={t.designer.ai} onClick={() => setDialog('ai')}>
              <Sparkles />
            </IconButton>
          )}
          <div className="mx-1 h-5 border-l" />
          <IconButton label={t.designer.undo} onClick={undo} disabled={!editor.canUndo}>
            <Undo2 />
          </IconButton>
          <IconButton label={t.designer.redo} onClick={redo} disabled={!editor.canRedo}>
            <Redo2 />
          </IconButton>
          <IconButton
            label={t.designer.layout}
            onClick={() => {
              change((s) => ({ ...s, graph: autoLayout(s.graph) }));
              setTimeout(() => void flow.fitView({ ...FIT, duration: 200 }), 50);
            }}
          >
            <AlignVerticalSpaceAround />
          </IconButton>
          <Button onClick={() => void store()} disabled={!dirty}>
            <Save />
            {t.common.save}
          </Button>
          {dirty && <span className="whitespace-nowrap text-warn text-xs">{t.common.unsaved}</span>}
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
            {environment && (
              <Badge tone="primary" className="font-mono">
                {t.mode[environment.mode]}
              </Badge>
            )}
            {type === 'scenario' && !environment ? (
              <span className="text-muted-foreground text-xs">{t.designer.noEnvironment}</span>
            ) : (
              <Select
                aria-label={t.nav.environments}
                className="w-auto min-w-36 max-w-64"
                value={environment?.id ?? ''}
                onChange={(id) =>
                  type === 'scenario'
                    ? useStore.getState().set({ environmentId: id })
                    : change((f) => ({ ...f, environmentId: id || null }) as Flow)
                }
                options={[
                  ...(type === 'scenario' ? [] : [{ value: '', label: t.designer.noEnvironmentNeeded }]),
                  ...defs.environments.map((e) => ({ value: e.id, label: e.name })),
                ]}
              />
            )}
            {type === 'pipeline' ? (
              <StreamControls
                id={saved.id}
                disabled={errors > 0}
                nodes={value.graph.nodes}
                beforeStart={() => store(true)}
              />
            ) : (
              <>
                {running && (
                  <Button
                    variant="danger"
                    className="border"
                    onClick={() => void call('run.cancel', { runId: mine.runId })}
                  >
                    <Square />
                    {t.designer.stop}
                  </Button>
                )}
                {(!running || type === 'workflow') && (
                  <Button
                    variant="primary"
                    disabled={errors > 0 || (type === 'scenario' && !environment)}
                    onClick={() => void start()}
                  >
                    <Play />
                    {t.designer.run}
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        <Palette
          type={type}
          onAdd={(k) => add(k)}
          disabled={(k) =>
            (NEEDS_CHANNEL.includes(k) && defs.channels.length === 0) ||
            (k === 'start' && value.graph.nodes.some((n) => n.kind === 'start'))
          }
        />
        {/* biome-ignore lint/a11y/noStaticElementInteractions: drop target; the palette buttons do the same with a click */}
        <div
          ref={canvas}
          className="relative min-w-0 flex-1"
          data-testid="canvas"
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }}
          onDrop={(e) => {
            const kind = e.dataTransfer.getData(DRAG_TYPE) as NodeKind;
            if (!kind) return;
            e.preventDefault();
            add(kind, flow.screenToFlowPosition({ x: e.clientX - 100, y: e.clientY - 20 }));
          }}
        >
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={(changes) => {
              const picked = changes.getByType('select');
              if (picked.length > 0)
                setSelected((s) => ({
                  ...s,
                  edges: value.graph.edges
                    .map((e) => e.id)
                    .filter((id) => picked.find((c) => c.id === id)?.selected ?? s.edges.includes(id)),
                }));
            }}
            onConnect={(c: Connection) => change((s) => connect(s, c.source, c.target, c.sourceHandle ?? 'out'))}
            deleteKeyCode={null}
            elevateEdgesOnSelect={false}
            minZoom={0.15}
            proOptions={{ hideAttribution: true }}
            connectionRadius={30}
          >
            <Background variant={BackgroundVariant.Dots} gap={20} />
            <Controls showInteractive={false} position="bottom-left" />
            <MiniMap
              pannable
              zoomable
              position="bottom-right"
              // Not a class: the drawing inside takes its size from here.
              style={{ width: 144, height: 96 }}
              nodeColor="var(--muted-foreground)"
            />
          </ReactFlow>
          {value.graph.nodes.length === 0 && (
            <div className="pointer-events-none absolute inset-0 grid place-items-center text-muted-foreground">
              {t.designer.emptyCanvas}
            </div>
          )}
          <StatusLine
            issues={issues}
            errors={errors}
            run={mine}
            stream={type === 'pipeline' ? saved.id : null}
            onPick={(id) => setSelected({ nodes: [id], edges: [] })}
            nodes={value.graph.nodes}
          />
        </div>
        <aside className="w-[clamp(17rem,23vw,28rem)] shrink-0 overflow-auto border-l bg-surface">
          {active ? (
            <Inspector
              key={active.id}
              type={type}
              own={saved.id}
              node={active}
              defs={defs}
              issues={issues.filter((i) => i.nodeId === active.id)}
              onRemove={remove}
              onDuplicate={duplicate}
              onChange={(c, tag) =>
                change(
                  (s) => ({
                    ...s,
                    graph: {
                      ...s.graph,
                      nodes: s.graph.nodes.map((n) => (n.id === active.id ? ({ ...n, ...c } as FlowNode) : n)),
                    },
                  }),
                  tag && `${active.id}:${tag}`,
                )
              }
            />
          ) : (
            <FlowProperties type={type} flow={value} change={change} input={input} onInput={setInput} />
          )}
        </aside>
      </div>
      <ConfirmRemove
        open={dialog === 'remove'}
        onClose={() => setDialog(null)}
        kind={kind}
        id={saved.id}
        name={saved.name}
        onRemoved={() => show(kind, null)}
      />
      {dialog === 'ai' && <AiDraft type={type} kind={kind} onClose={() => setDialog(null)} />}
    </div>
  );
}

function IconButton({
  label,
  children,
  ...props
}: {
  label: string;
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button size="icon" variant="ghost" aria-label={label} title={label} {...props}>
      {children}
    </Button>
  );
}

function StatusLine({
  issues,
  errors,
  run,
  stream,
  nodes,
  onPick,
}: {
  issues: GraphIssue[];
  errors: number;
  run: RunView | null;
  /** ID of the stream that is edited. */
  stream: string | null;
  nodes: FlowNode[];
  onPick: (id: string) => void;
}) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const title = (id: string | null) => {
    const n = nodes.find((x) => x.id === id);
    return n ? `${n.label || t.node[n.kind]}: ` : '';
  };
  return (
    <div className="absolute top-3 left-3 z-10 grid max-w-[calc(100%-1.5rem)] gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={issues.length === 0}
          onClick={() => setOpen(!open)}
          data-testid="issues"
          className={cn(
            'flex items-center gap-1.5 rounded-md border bg-surface px-2.5 py-1 text-xs shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring',
            errors > 0 ? 'text-bad' : issues.length > 0 ? 'text-warn' : 'text-ok',
          )}
        >
          {issues.length > 0 ? <CircleAlert className="size-3.5" /> : <CircleCheck className="size-3.5" />}
          {issues.length > 0 ? `${t.designer.issues} ${issues.length}` : t.designer.noIssues}
        </button>
        {run && (
          <div
            data-testid="run-state"
            className="flex items-center gap-2 rounded-md border bg-surface px-2.5 py-1 text-xs shadow-sm"
          >
            <RunBadge status={run.status} />
            <span className="tabular-nums">
              {t.designer.messages} {run.messages.toLocaleString()} · {duration(run.elapsedMs)}
            </span>
            <button
              type="button"
              className="font-medium text-primary underline-offset-2 hover:underline"
              onClick={() => openRun(run.runId)}
            >
              {t.designer.openRun}
            </button>
          </div>
        )}
      </div>
      {stream && <StreamLine id={stream} />}
      {run?.error && (
        <p className="rounded-md border border-bad bg-surface px-2.5 py-1.5 text-bad text-xs shadow-sm">{run.error}</p>
      )}
      {open && issues.length > 0 && (
        <ul className="max-h-60 overflow-auto rounded-md border bg-surface p-1 shadow-md">
          {issues.map((i, at) => (
            <li key={at}>
              <button
                type="button"
                className="w-full rounded px-2 py-1 text-left text-xs hover:bg-muted"
                onClick={() => i.nodeId && onPick(i.nodeId)}
              >
                <span className={i.severity === 'error' ? 'text-bad' : 'text-warn'}>
                  {i.severity === 'error' ? t.designer.errors : t.designer.warnings}
                </span>{' '}
                {title(i.nodeId)}
                {t.issue[i.code]}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
