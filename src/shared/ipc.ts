import { z } from 'zod';
import type { GraphIssue } from '../core/graph.ts';
import type { AdapterManifest } from '../core/port.ts';
import {
  Channel,
  type Definitions,
  ENTITY_KINDS,
  type EntityKind,
  type EntityOf,
  type Environment,
  FaultSpec,
  Id,
  type Line,
  type LoadTest,
  Mapping,
  MessageSchema,
  Pipeline,
  RUN_KINDS,
  type RunKind,
  type RunRecord,
  type RunStatus,
  Scenario,
  Schedule,
  type Station,
  type StepResult,
  type TraceMessage,
  Workflow,
} from './model.ts';

/** Every request the UI can make. Main checks the payload against these before anything runs. */

const Kind = z.enum(ENTITY_KINDS as [EntityKind, ...EntityKind[]]);
const Page = { limit: z.number().int().min(1).max(1000).default(100), offset: z.number().int().min(0).default(0) };

export const StepQuery = z.object({
  runId: Id,
  nodeId: Id.optional(),
  status: z.enum(['passed', 'failed', 'skipped']).optional(),
  ...Page,
});
export type StepQuery = z.infer<typeof StepQuery>;
export const RunQuery = z.object({
  kind: z.enum(RUN_KINDS).optional(),
  /** The scenario, workflow, stream, line or load test. */
  subjectId: Id.optional(),
  /** Who started it: `user`, `run <id>`, `stream <id>`, … */
  origin: z.string().max(200).optional(),
  status: z.enum(['queued', 'running', 'passed', 'failed', 'cancelled', 'aborted']).optional(),
  ...Page,
});
export type RunQuery = z.infer<typeof RunQuery>;
export const TraceQuery = z.object({
  /** Missing: every run, which is how one correlation ID is followed from engine to engine. */
  runId: Id.optional(),
  correlationId: z.string().max(200).optional(),
  channelId: Id.optional(),
  text: z.string().max(200).optional(),
  onlyProblems: z.boolean().optional(),
  ...Page,
});
export type TraceQuery = z.infer<typeof TraceQuery>;
export type StepRow = StepResult & { seq: number };
export type TraceRow = TraceMessage & { seq: number };

export const AiSettings = z.object({
  enabled: z.boolean().default(false),
  provider: z.enum(['anthropic', 'openai-compatible']).default('anthropic'),
  baseUrl: z.string().max(500).default(''),
  model: z.string().max(100).default(''),
  secretId: Id.nullable().default(null),
  /** Message bodies leave this PC only when this is on. */
  sendPayloads: z.boolean().default(false),
});
export type AiSettings = z.infer<typeof AiSettings>;
/** What everything that runs at the same time may use together. */
export const Limits = z.object({
  /** Test runs at the same time. More wait in line. */
  scenarioRuns: z.number().int().min(1).max(20).default(4),
  scenarioMemoryMb: z.number().int().min(128).max(16_384).default(1024),
  workflowRuns: z.number().int().min(1).max(1000).default(100),
  /** Threads that share all workflow runs. */
  workflowWorkers: z.number().int().min(1).max(16).default(2),
  workflowMemoryMb: z.number().int().min(128).max(16_384).default(512),
  pipelines: z.number().int().min(1).max(50).default(10),
  lines: z.number().int().min(1).max(50).default(10),
  /** Finished runs that are kept, by kind. */
  keepRuns: z.number().int().min(10).max(1_000_000).default(2000),
  metricsDays: z.number().int().min(1).max(365).default(7),
});
export type Limits = z.infer<typeof Limits>;
export const Language = z.enum(['ko', 'en']);
export type Language = z.infer<typeof Language>;
export const Settings = z.object({
  language: Language.default('ko'),
  theme: z.enum(['light', 'dark', 'system']).default('dark'),
  ai: AiSettings.default(() => AiSettings.parse({})),
  limits: Limits.default(() => Limits.parse({})),
  /** The only folder that file steps can reach. Empty: `files` in the data folder. */
  filesRoot: z.string().max(1000).default(''),
  /** Closing the window leaves schedules and streams running. */
  background: z.boolean().default(false),
});
export type Settings = z.infer<typeof Settings>;
/** Without defaults: a field that is not sent must stay as it is, not go back to its first value. */
export const SettingsPatch = z.object({
  language: Language.optional(),
  theme: z.enum(['light', 'dark', 'system']).optional(),
  ai: AiSettings.optional(),
  limits: Limits.optional(),
  background: z.boolean().optional(),
});

/** The key of saved workflow states lies among the passwords and is not for the UI to change. */
const SecretId = Id.refine((id) => id !== 'state-key');

export const REQUESTS = {
  'catalog.manifests': z.null(),
  'entity.list': z.object({ kind: Kind }),
  'entity.save': z.object({ kind: Kind, value: z.record(z.string(), z.unknown()) }),
  'entity.remove': z.object({ kind: Kind, id: Id }),
  'flow.validate': z.discriminatedUnion('type', [
    z.object({ type: z.literal('scenario'), value: Scenario, environmentId: Id.nullable() }),
    z.object({ type: z.literal('workflow'), value: Workflow, environmentId: Id.nullable() }),
    z.object({ type: z.literal('pipeline'), value: Pipeline, environmentId: Id.nullable() }),
  ]),
  'mapping.preview': z.object({ mapping: Mapping, input: z.string().max(1_000_000) }),
  'schema.preview': z.object({ schema: MessageSchema, input: z.string().max(1_000_000) }),
  'channel.test': z.object({ channel: Channel, binding: z.enum(['real', 'virtual']), environmentId: Id.nullable() }),
  'simulator.start': z.object({ channelId: Id, environmentId: Id.nullable() }),
  'simulator.stop': z.object({ channelId: Id }),
  'simulator.list': z.null(),
  'run.start': z.object({ scenarioId: Id, environmentId: Id }),
  /** Progress of a workflow run is sent only while someone looks at it. */
  'run.watch': z.object({ runId: Id.nullable() }),
  'workflow.start': z.object({ workflowId: Id, input: z.record(z.string(), z.unknown()).default({}) }),
  'workflow.retry': z.object({ runId: Id, useLatest: z.boolean().default(false) }),
  'schedule.preview': z.object({ schedule: Schedule }),
  'pipeline.start': z.object({
    pipelineId: Id,
    /** Process again everything since this moment (epoch milliseconds). */
    sinceTs: z.number().min(0).nullable().default(null),
  }),
  'pipeline.stop': z.object({ pipelineId: Id, mode: z.enum(['stop', 'drain']).default('stop') }),
  'pipeline.fault': z.object({ pipelineId: Id, nodeId: Id, spec: FaultSpec.nullable() }),
  'dlq.list': z.object({ pipelineId: Id, text: z.string().max(200).default(''), ...Page }),
  /** `ids: null` stands for all of them. */
  'dlq.retry': z.object({ pipelineId: Id, ids: z.array(z.number().int()).max(10_000).nullable() }),
  'dlq.remove': z.object({ pipelineId: Id, ids: z.array(z.number().int()).max(10_000).nullable() }),
  'line.start': z.object({ lineId: Id, environmentId: Id.nullable() }),
  'line.stop': z.object({ lineId: Id }),
  'load.start': z.object({ loadTestId: Id, environmentId: Id.nullable() }),
  'load.stop': z.object({ loadTestId: Id }),
  'plugin.list': z.null(),
  /** Main asks for the folder and warns about what a plugin can do. */
  'plugin.install': z.null(),
  'plugin.enable': z.object({ name: z.string().max(60), on: z.boolean() }),
  'plugin.remove': z.object({ name: z.string().max(60) }),
  /** Main asks for the folder that file steps can reach. */
  'files.choose': z.null(),
  'monitor.now': z.null(),
  'monitor.history': z.object({ subject: z.string().max(200), since: z.number().min(0) }),
  'monitor.errors': z.object({ minutes: z.number().int().min(1).max(1440) }),
  'run.cancel': z.object({ runId: Id }),
  'run.list': RunQuery,
  'run.get': z.object({ runId: Id }),
  'run.steps': StepQuery,
  'run.remove': z.object({ runId: Id }),
  'trace.query': TraceQuery,
  'trace.flows': z.object({ runId: Id, limit: z.number().int().min(1).max(1000).default(200) }),
  'trace.live': z.null(),
  'report.export': z.object({ runId: Id, format: z.enum(['html', 'xlsx']), language: z.enum(['ko', 'en']) }),
  'secret.save': z.object({
    id: SecretId.nullable(),
    label: z.string().max(200),
    value: z.string().min(1).max(100_000),
  }),
  'secret.remove': z.object({ id: SecretId }),
  'secret.status': z.null(),
  'settings.get': z.null(),
  'settings.set': SettingsPatch,
  'ai.models': z.null(),
  'ai.analyzeRun': z.object({ runId: Id, language: z.enum(['ko', 'en']) }),
  'ai.draft': z.object({
    type: z.enum(['scenario', 'workflow', 'pipeline']),
    prompt: z.string().trim().min(1).max(4000),
    language: z.enum(['ko', 'en']),
  }),
  'sample.install': z.null(),
} as const;
export type RequestName = keyof typeof REQUESTS;
export type RequestInput<K extends RequestName> = z.input<(typeof REQUESTS)[K]>;

export interface SimulatorInfo {
  channelId: string;
  state: string;
  reason: string;
  /** Held open by a run, not only by the user. */
  inUse: boolean;
}
export interface PreviewResult {
  output: string;
  problems: string[];
}
export interface TestResult {
  ok: boolean;
  message: string;
  durationMs: number;
}
export interface SecretStatus {
  /** `os`: encrypted with the OS key store. `memory`: kept only until the app closes. */
  protection: 'os' | 'memory';
  backend: string;
}
export interface RunSnapshot {
  /** What was carried out, as it was at that moment. */
  subject: Scenario | Workflow | Pipeline | Line | LoadTest;
  environment: Environment;
  defs: Definitions;
}

export interface Responses {
  'catalog.manifests': AdapterManifest[];
  'entity.list': EntityOf<EntityKind>[];
  'entity.save': EntityOf<EntityKind>;
  'entity.remove': null;
  'flow.validate': GraphIssue[];
  'mapping.preview': PreviewResult;
  'schema.preview': PreviewResult;
  'channel.test': TestResult;
  'simulator.start': null;
  'simulator.stop': null;
  'simulator.list': SimulatorInfo[];
  'run.start': { runId: string };
  'run.watch': null;
  'workflow.start': { runId: string };
  'workflow.retry': null;
  'schedule.preview': { next: number[]; error: string };
  'pipeline.start': { runId: string };
  'pipeline.stop': { complete: boolean };
  'pipeline.fault': null;
  'dlq.list': { total: number; items: DeadLetterRow[] };
  'dlq.retry': { count: number };
  'dlq.remove': { count: number };
  'line.start': { runId: string };
  'line.stop': null;
  'load.start': { runId: string };
  'load.stop': null;
  'plugin.list': PluginInfo[];
  'plugin.install': PluginInfo | null;
  'plugin.enable': PluginInfo[];
  'plugin.remove': PluginInfo[];
  'files.choose': Settings;
  'monitor.now': MonitorSnapshot;
  'monitor.history': MetricPoint[];
  'monitor.errors': ErrorOverview;
  'run.cancel': null;
  'run.list': { total: number; items: RunRecord[] };
  'run.get': { run: RunRecord; snapshot: RunSnapshot };
  'run.steps': { total: number; items: StepRow[] };
  'run.remove': null;
  'trace.query': { total: number; items: TraceRow[] };
  'trace.flows': { correlationId: string; messages: number; startedAt: number; durationMs: number; errors: number }[];
  'trace.live': TraceMessage[];
  'report.export': { path: string | null };
  'secret.save': { id: string };
  'secret.remove': null;
  'secret.status': SecretStatus;
  'settings.get': Settings;
  'settings.set': Settings;
  'ai.models': string[];
  'ai.analyzeRun': { text: string };
  'ai.draft': { flow: Scenario | Workflow | Pipeline; issues: GraphIssue[] };
  'sample.install': { scenarioIds: string[] };
}

export interface StreamStatus {
  pipelineId: string;
  name: string;
  runId: string;
  state: 'starting' | 'running' | 'waiting' | 'draining' | 'stopped' | 'failed' | 'restarting';
  reason: string;
  startedAt: number;
  restarts: number;
  counters: {
    read: number;
    delivered: number;
    filtered: number;
    duplicates: number;
    dead: number;
    retries: number;
    dropped: number;
    reconnects: number;
  };
  /** Delivered and read during the last second. */
  perSecond: number;
  readPerSecond: number;
  inFlight: number;
  lag: number;
  partitions: number;
  queues: Record<string, { size: number; peak: number; limit: number }>;
  p50: number;
  p95: number;
  p99: number;
  busy: number;
  heapMb: number;
  workers: number;
}
export interface DeadLetterRow {
  id: number;
  ts: number;
  nodeId: string;
  error: string;
  attempts: number;
  status: 'dead' | 'retry' | 'busy';
  origin: string;
  payload: unknown;
  headers: Record<string, string>;
  address: string;
  correlationId: string;
  eventTs: number;
}
export interface StationView {
  id: string;
  name: string;
  kind: Station['kind'];
  state: 'idle' | 'busy' | 'blocked' | 'down' | 'waiting';
  inside: number;
  capacity: number;
  done: number;
  rejected: number;
  failures: number;
  busy: number;
  down: number;
  blocked: number;
}
export interface LineStatus {
  lineId: string;
  name: string;
  runId: string;
  startedAt: number;
  items: number;
  created: number;
  finished: number;
  rejected: number;
  inside: number;
  avgLeadMs: number;
  sent: number;
  failed: number;
  skipped: number;
  lastError: string;
  stations: StationView[];
}
export interface LoadStatus {
  loadTestId: string;
  name: string;
  runId: string;
  startedAt: number;
  durationMs: number;
  finishing: boolean;
  figures: {
    sent: number;
    ok: number;
    failed: number;
    behindMs: number;
    inFlight: number;
    peakInFlight: number;
    seconds: number;
    rate: number;
    peakRate: number;
    p50: number;
    p95: number;
    p99: number;
    max: number;
    errorRate: number;
    received: number;
    lost: number;
    duplicates: number;
    e2eP95: number;
    e2eP99: number;
  };
  perSecond: number;
  recentP95: number;
  recentP99: number;
  errors: { text: string; count: number }[];
}
export interface ProcessView {
  name: string;
  /** Percent of one core. */
  cpu: number;
  memoryMb: number;
}
/** One thing that runs or has run, with how it is doing. */
export interface ErrorSubject {
  kind: RunKind;
  id: string;
  name: string;
  running: number;
  waiting: number;
  /** Runs that ended in the period. */
  passed: number;
  failed: number;
  errors: number;
  /** Those of them for which the flow has a path of its own. */
  handled: number;
  /** Different errors. */
  groups: number;
  lastText: string;
  lastTs: number;
  /** Errors in each part of the period. */
  series: number[];
}
/** The same error, however often it happened. */
export interface ErrorGroup {
  key: string;
  kind: RunKind;
  id: string;
  name: string;
  /** Name of the step. */
  where: string;
  /** Empty for those that were too many different ones to keep apart. */
  text: string;
  count: number;
  handled: number;
  firstTs: number;
  lastTs: number;
  /** The last run that had it. */
  runId: string;
}
export interface ErrorOverview {
  /** Start of the period, and how long each part of the series is. */
  from: number;
  width: number;
  subjects: ErrorSubject[];
  /** The latest first, not more than fit on a page, with some of each subject. */
  groups: ErrorGroup[];
  groupCount: number;
}
/** What is going on at one moment, sent to the UI every second. */
export interface MonitorSnapshot {
  ts: number;
  processes: ProcessView[];
  engine: { busy: number; heapMb: number };
  scenarios: { active: number; waiting: number };
  workflows: { active: number; waiting: number; started: number; passed: number; failed: number; perSecond: number };
  streams: StreamStatus[];
  lines: LineStatus[];
  loads: LoadStatus[];
  endpoints: number;
  /** Of the last ten minutes. */
  errors: number;
}
/** One point of a curve. */
export type MetricPoint = { ts: number } & Record<string, number>;

export interface PluginInfo {
  name: string;
  protocol: string;
  enabled: boolean;
  version: string;
  label: string;
  description: string;
  author: string;
  operations: string[];
  problem: string;
}

export interface NodeProgress {
  running: number;
  passed: number;
  failed: number;
  skipped: number;
  lastMs: number;
  message: string;
}
export interface Events {
  'run.progress': { runId: string; nodes: Record<string, NodeProgress>; messages: number; elapsedMs: number };
  'run.finished': { runId: string; kind: RunKind; status: RunStatus; error: string };
  'settings.changed': Settings;
  monitor: MonitorSnapshot;
  /** A stream of the app that could not start yet. */
  'pipeline.problem': { pipelineId: string; error: string };
  /** A schedule that could not start its workflow. */
  'workflow.schedule': { workflowId: string; error: string };
  'endpoint.status': { channelId: string; side: 'peer' | 'system'; state: string; reason: string };
  'host.status': { state: 'ready' | 'restarting' | 'failed'; reason: string };
}
export type EventName = keyof Events;
export const EVENT_NAMES: EventName[] = [
  'run.progress',
  'run.finished',
  'workflow.schedule',
  'pipeline.problem',
  'monitor',
  'settings.changed',
  'endpoint.status',
  'host.status',
];

export type IpcResult<T> =
  { ok: true; data: T } | { ok: false; error: { code: string; message: string; issues?: unknown } };

export interface InLoopApi {
  invoke<K extends RequestName>(name: K, input: RequestInput<K>): Promise<IpcResult<Responses[K]>>;
  on<K extends EventName>(name: K, listener: (data: Events[K]) => void): () => void;
}
