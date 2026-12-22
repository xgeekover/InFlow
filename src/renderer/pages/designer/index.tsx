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
import { KeyValues } from '@/components/key-values.tsx';
import { RunBadge } from '@/components/run-badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input, Textarea } from '@/components/ui/input.tsx';
import { Badge, Dialog, Empty, Field, Section } from '@/components/ui/misc.tsx';
import { NumberInput } from '@/components/ui/number.tsx';
import { Select } from '@/components/ui/select.tsx';
import { Welcome } from '@/components/welcome.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { ApiError, call } from '@/lib/api.ts';
import { type Defs, useDefinitions } from '@/lib/definitions.ts';
import { fingerprint } from '@/lib/draft.ts';
import { useEntities, useErrorText, useSave, useSettings } from '@/lib/queries.ts';
import { claimRun, leave, toast, useStore } from '@/lib/store.ts';
import { cn, duration, newId } from '@/lib/utils.ts';
import type { GraphIssue } from '../../../core/graph.ts';
import { EMPTY_ENVIRONMENT } from '../../../shared/defaults.ts';
import type { FlowNode, NodeKind, Scenario } from '../../../shared/model.ts';
import { BackEdge } from './back-edge.tsx';
import { addNode, connect, duplicateNodes, emptyScenario, makeNode, removeParts, useScenarioEditor } from './editor.ts';
import { Inspector } from './inspector.tsx';
import { autoLayout } from './layout.ts';
import { DRAG_TYPE, Palette } from './palette.tsx';
import { StepNode, type StepNodeType } from './step-node.tsx';

const NO_ISSUES: GraphIssue[] = [];
/** Leaves room for the status line at the top. */
const FIT = { maxZoom: 1, padding: { top: '56px', bottom: '24px', left: '24px', right: '24px' } } as const;
const nodeTypes = { step: StepNode };
const edgeTypes = { back: BackEdge };
const NEEDS_CHANNEL: NodeKind[] = ['action', 'expect', 'fault', 'verify'];

export function DesignerPage() {
  const { t } = useLocale();
  const { items: scenarios, loaded } = useEntities('scenarios');
  const defs = useDefinitions();
  const scenarioId = useStore((s) => s.scenarioId);
  const save = useSave();
  const saved = scenarios.find((s) => s.id === scenarioId) ?? scenarios[0];

  const create = async () => {
    const s = emptyScenario(t.designer.newName);
    if (defs.environments.length === 0)
      await save.mutateAsync({ kind: 'environments', value: EMPTY_ENVIRONMENT, quiet: true });
    await save.mutateAsync({ kind: 'scenarios', value: s, quiet: true });
    useStore.setState({ scenarioId: s.id });
  };
  if (!loaded) return <Empty>{t.common.loading}</Empty>;
  if (!saved) return <Welcome onCreate={create} />;
  return (
    <ReactFlowProvider>
      <Editor
        key={saved.id}
        saved={saved}
        scenarios={scenarios}
        defs={defs}
        onCreate={() => leave(() => void create())}
      />
    </ReactFlowProvider>
  );
}

/** One line under the title that says what the step does. */
function useDetail(defs: Defs) {
  const { t } = useLocale();
  return (n: FlowNode): string => {
    switch (n.kind) {
      case 'action':
        return [defs.channel(n.data.channelId)?.name ?? t.form.chooseChannel, n.data.address || n.data.operation]
          .filter(Boolean)
          .join(' · ');
      case 'expect':
        return [
          defs.channel(n.data.channelId)?.name ?? t.form.chooseChannel,
          n.data.count > 1 ? `×${n.data.count}` : '',
          n.data.address,
        ]
          .filter(Boolean)
          .join(' · ');
      case 'fault':
        return `${defs.channel(n.data.channelId)?.name ?? t.form.chooseChannel} · ${n.data.action === 'clear' ? t.form.clear : n.data.spec ? t.fault[n.data.spec.kind] : ''}`;
      case 'verify':
        return `${defs.channel(n.data.fromChannelId)?.name ?? '?'} → ${defs.channel(n.data.toChannelId)?.name ?? '?'}`;
      case 'assert':
        return n.data.assertions.map((a) => a.name || `${a.left} ${t.op[a.op]} ${a.right}`).join(', ');
      case 'condition':
        return n.data.when.items.map((a) => `${a.left} ${t.op[a.op]} ${a.right}`).join(', ');
      case 'map':
        return defs.mappings.find((m) => m.id === n.data.mappingId)?.name ?? '';
      case 'set':
        return Object.keys(n.data.values).join(', ');
      case 'delay':
        return duration(n.data.ms);
      case 'loop':
        return n.data.kind === 'count'
          ? `×${n.data.count}${n.data.concurrency > 1 ? ` (${n.data.concurrency})` : ''}`
          : n.data.kind === 'each'
            ? n.data.list
            : t.form.loopWhile;
      default:
        return '';
    }
  };
}

function Editor({
  saved,
  scenarios,
  defs,
  onCreate,
}: {
  saved: Scenario;
  scenarios: Scenario[];
  defs: Defs;
  onCreate: () => void;
}) {
  const { t } = useLocale();
  const editor = useScenarioEditor(saved);
  const { scenario, change, undo, redo } = editor;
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
  const environment =
    defs.environments.find((e) => e.id === chosenEnvironment) ??
    defs.environments.find((e) => e.mode === 'simulation') ??
    defs.environments[0];
  const run = useStore((s) => s.run);
  const running = run?.status === 'running';
  const mine = run?.scenarioId === saved.id ? run : null;
  const canvas = useRef<HTMLDivElement>(null);
  const lastChannel = useRef<string | null>(null);
  const detail = useDetail(defs);

  const dirty = useMemo(() => fingerprint(scenario) !== fingerprint(saved), [scenario, saved]);
  useEffect(() => {
    useStore.setState({ guard: () => dirty });
    return () => useStore.setState({ guard: null });
  }, [dirty]);

  // Checked by the engine itself, so the screen and a run never disagree.
  const [settled, setSettled] = useState(scenario);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(scenario), 250);
    return () => clearTimeout(timer);
  }, [scenario]);
  const { data: issues = NO_ISSUES } = useQuery({
    // Refetched when a definition changes because `defs` is part of what is checked.
    queryKey: ['validate', settled, environment, defs.channels, defs.schemas, defs.mappings],
    queryFn: () => call('scenario.validate', { scenario: settled, environmentId: environment?.id ?? null }),
    placeholderData: (previous) => previous,
    gcTime: 0,
  });
  const errors = issues.filter((i) => i.severity === 'error').length;

  // React Flow keeps positions while dragging; the scenario gets them when the drag ends.
  const build = useCallback(
    (): StepNodeType[] =>
      scenario.graph.nodes.map((n) => {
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
          },
        };
      }),
    [scenario, issues, selected.nodes, detail, mine],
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
  }, [scenario, issues, selected.nodes, mine, defs.channels, defs.mappings, t]);
  const edges = useMemo<Edge[]>(() => {
    const heights = new Map(scenario.graph.nodes.map((n) => [n.id, n.y]));
    return scenario.graph.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.handle,
      selected: selected.edges.includes(e.id),
      type: (heights.get(e.target) ?? 0) <= (heights.get(e.source) ?? 0) ? 'back' : 'smoothstep',
      pathOptions: { offset: 14, borderRadius: 6 },
      animated: (mine?.nodes[e.target]?.running ?? 0) > 0,
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
    }));
  }, [scenario.graph, selected.edges, mine]);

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

  const active = scenario.graph.nodes.find((n) => n.id === selected.nodes[0] && selected.nodes.length === 1);
  if (active && 'channelId' in active.data) lastChannel.current = active.data.channelId;
  const pickChannel = () => defs.channel(lastChannel.current ?? '') ?? defs.channels[0];
  const add = (kind: NodeKind, at?: { x: number; y: number }) => {
    const box = canvas.current!.getBoundingClientRect();
    const spot =
      at ??
      (active
        ? { x: active.x, y: active.y + 130 }
        : flow.screenToFlowPosition({ x: box.x + box.width / 2 - 100, y: box.y + box.height / 2 }));
    // Never on top of another node.
    while (scenario.graph.nodes.some((n) => Math.abs(n.x - spot.x) < 200 && Math.abs(n.y - spot.y) < 80)) spot.x += 260;
    const node = makeNode(kind, Math.round(spot.x), Math.round(spot.y), pickChannel(), defs.manifests);
    change((s) => addNode(s, node, at ? null : (active?.id ?? null)));
    setSelected({ nodes: [node.id], edges: [] });
  };
  const remove = () => {
    change((s) => removeParts(s, selected.nodes, selected.edges));
    setSelected({ nodes: [], edges: [] });
  };
  const duplicate = () => {
    const { next, ids } = duplicateNodes(scenario, selected.nodes);
    change(() => next);
    setSelected({ nodes: ids, edges: [] });
  };
  const store = async (quiet = false) => {
    if (dirty) await save.mutateAsync({ kind: 'scenarios', value: scenario, quiet });
  };
  const start = async () => {
    if (!environment) return toast('bad', t.designer.noEnvironment);
    try {
      await store(true);
      const { runId } = await call('run.start', { scenarioId: saved.id, environmentId: environment.id });
      claimRun(runId, saved.id);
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
      <div className="flex h-12 shrink-0 items-center gap-1.5 border-b bg-surface px-3">
        <Select
          aria-label={t.designer.scenarios}
          className="w-64 font-medium"
          value={saved.id}
          onChange={(id) => leave(() => useStore.setState({ scenarioId: id }))}
          options={scenarios.map((s) => ({ value: s.id, label: s.name }))}
        />
        <IconButton label={t.designer.create} onClick={onCreate}>
          <Plus />
        </IconButton>
        <IconButton
          label={t.designer.copyName}
          onClick={async () => {
            const copy = {
              ...structuredClone(scenario),
              id: newId(),
              name: `${scenario.name} (${t.designer.copyName})`.slice(0, 120),
            };
            await save.mutateAsync({ kind: 'scenarios', value: copy, quiet: true });
            leave(() => useStore.setState({ scenarioId: copy.id }));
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
        {dirty && <span className="text-warn text-xs">{t.common.unsaved}</span>}
        <div className="flex-1" />
        {environment ? (
          <>
            <Badge tone="primary" className="font-mono">
              {t.mode[environment.mode]}
            </Badge>
            <Select
              aria-label={t.nav.environments}
              className="w-48"
              value={environment.id}
              onChange={(id) => useStore.getState().set({ environmentId: id })}
              options={defs.environments.map((e) => ({ value: e.id, label: e.name }))}
            />
          </>
        ) : (
          <span className="text-muted-foreground text-xs">{t.designer.noEnvironment}</span>
        )}
        {running ? (
          <Button variant="danger" className="border" onClick={() => void call('run.cancel', { runId: run.runId })}>
            <Square />
            {t.designer.stop}
          </Button>
        ) : (
          <Button variant="primary" disabled={errors > 0 || !environment} onClick={() => void start()}>
            <Play />
            {t.designer.run}
          </Button>
        )}
      </div>

      <div className="flex min-h-0 flex-1">
        <Palette
          onAdd={(k) => add(k)}
          disabled={(k) =>
            (NEEDS_CHANNEL.includes(k) && defs.channels.length === 0) ||
            (k === 'start' && scenario.graph.nodes.some((n) => n.kind === 'start'))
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
                  edges: scenario.graph.edges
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
              className="!h-24 !w-36"
              nodeColor="var(--muted-foreground)"
            />
          </ReactFlow>
          {scenario.graph.nodes.length === 0 && (
            <div className="pointer-events-none absolute inset-0 grid place-items-center text-muted-foreground">
              {t.designer.emptyCanvas}
            </div>
          )}
          <StatusLine
            issues={issues}
            errors={errors}
            run={mine}
            onPick={(id) => setSelected({ nodes: [id], edges: [] })}
            nodes={scenario.graph.nodes}
          />
        </div>
        <aside className="w-80 shrink-0 overflow-auto border-l bg-surface">
          {active ? (
            <Inspector
              key={active.id}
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
            <div className="grid gap-4 p-4">
              <h3 className="font-semibold">{t.designer.scenarioProperties}</h3>
              <Field label={t.common.name} error={scenario.name.trim() === '' ? ' ' : undefined}>
                {(id) => (
                  <Input
                    id={id}
                    aria-invalid={scenario.name.trim() === ''}
                    value={scenario.name}
                    maxLength={120}
                    onChange={(e) => change((s) => ({ ...s, name: e.target.value }), 'name')}
                  />
                )}
              </Field>
              <Field label={t.common.description}>
                {(id) => (
                  <Textarea
                    id={id}
                    className="font-sans text-sm"
                    value={scenario.description}
                    maxLength={4000}
                    onChange={(e) => change((s) => ({ ...s, description: e.target.value }), 'description')}
                  />
                )}
              </Field>
              <Field label={t.designer.timeout}>
                {(id) => (
                  <NumberInput
                    id={id}
                    min={1000}
                    max={86_400_000}
                    value={scenario.timeoutMs}
                    onChange={(timeoutMs) => change((s) => ({ ...s, timeoutMs }), 'timeout')}
                  />
                )}
              </Field>
              <Section title={t.designer.variables}>
                <KeyValues
                  value={scenario.variables}
                  onChange={(variables) => change((s) => ({ ...s, variables }), 'variables')}
                />
              </Section>
              <p className="text-muted-foreground text-xs">{t.designer.selectNode}</p>
            </div>
          )}
        </aside>
      </div>
      <ConfirmRemove
        open={dialog === 'remove'}
        onClose={() => setDialog(null)}
        kind="scenarios"
        id={saved.id}
        name={saved.name}
        onRemoved={() => useStore.setState({ scenarioId: null })}
      />
      {dialog === 'ai' && <AiDraft onClose={() => setDialog(null)} />}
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
  nodes,
  onPick,
}: {
  issues: GraphIssue[];
  errors: number;
  run: import('@/lib/store.ts').RunView | null;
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
    <div className="absolute top-3 left-3 z-10 grid max-w-[60%] gap-2">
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
              onClick={() => useStore.getState().go('runs', () => useStore.setState({ selectedRun: run.runId }))}
            >
              {t.designer.openRun}
            </button>
          </div>
        )}
      </div>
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

function AiDraft({ onClose }: { onClose: () => void }) {
  const { t, lang } = useLocale();
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const save = useSave();
  const errorText = useErrorText();
  const make = async () => {
    setBusy(true);
    try {
      const { scenario } = await call('ai.draftScenario', { prompt, language: lang });
      // Saved as a new scenario: a draft never replaces the user's own work and is not run by itself.
      const placed = { ...scenario, graph: autoLayout(scenario.graph) };
      await save.mutateAsync({ kind: 'scenarios', value: placed, quiet: true });
      onClose();
      leave(() => useStore.setState({ scenarioId: scenario.id }));
    } catch (e) {
      toast('bad', errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={t.designer.ai}
      footer={
        <>
          <Button onClick={onClose}>{t.common.cancel}</Button>
          <Button variant="primary" disabled={busy || prompt.trim() === ''} onClick={() => void make()}>
            {busy ? t.designer.aiWorking : t.designer.aiMake}
          </Button>
        </>
      }
    >
      <Field label={t.designer.aiPrompt} hint={t.designer.aiHint}>
        {(id) => (
          <Textarea
            id={id}
            rows={6}
            maxLength={4000}
            className="font-sans text-sm"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        )}
      </Field>
    </Dialog>
  );
}
