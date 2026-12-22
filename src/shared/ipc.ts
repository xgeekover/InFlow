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
  Id,
  Mapping,
  MessageSchema,
  type RunRecord,
  type RunStatus,
  Scenario,
  type StepResult,
  type TraceMessage,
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
export const TraceQuery = z.object({
  runId: Id,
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
export const Settings = z.object({
  language: z.enum(['ko', 'en']).default('ko'),
  theme: z.enum(['system', 'light', 'dark']).default('system'),
  ai: AiSettings.default(() => AiSettings.parse({})),
});
export type Settings = z.infer<typeof Settings>;
/** Without defaults: a field that is not sent must stay as it is, not go back to its first value. */
export const SettingsPatch = z.object({
  language: z.enum(['ko', 'en']).optional(),
  theme: z.enum(['system', 'light', 'dark']).optional(),
  ai: AiSettings.optional(),
});

export const REQUESTS = {
  'catalog.manifests': z.null(),
  'entity.list': z.object({ kind: Kind }),
  'entity.save': z.object({ kind: Kind, value: z.record(z.string(), z.unknown()) }),
  'entity.remove': z.object({ kind: Kind, id: Id }),
  'scenario.validate': z.object({ scenario: Scenario, environmentId: Id.nullable() }),
  'mapping.preview': z.object({ mapping: Mapping, input: z.string().max(1_000_000) }),
  'schema.preview': z.object({ schema: MessageSchema, input: z.string().max(1_000_000) }),
  'channel.test': z.object({ channel: Channel, binding: z.enum(['real', 'virtual']), environmentId: Id.nullable() }),
  'simulator.start': z.object({ channelId: Id, environmentId: Id.nullable() }),
  'simulator.stop': z.object({ channelId: Id }),
  'simulator.list': z.null(),
  'run.start': z.object({ scenarioId: Id, environmentId: Id }),
  'run.cancel': z.object({ runId: Id }),
  'run.list': z.object(Page),
  'run.get': z.object({ runId: Id }),
  'run.steps': StepQuery,
  'run.remove': z.object({ runId: Id }),
  'trace.query': TraceQuery,
  'trace.flows': z.object({ runId: Id, limit: z.number().int().min(1).max(1000).default(200) }),
  'trace.live': z.null(),
  'report.export': z.object({ runId: Id, format: z.enum(['html', 'xlsx']), language: z.enum(['ko', 'en']) }),
  'secret.save': z.object({ id: Id.nullable(), label: z.string().max(200), value: z.string().min(1).max(100_000) }),
  'secret.remove': z.object({ id: Id }),
  'secret.status': z.null(),
  'settings.get': z.null(),
  'settings.set': SettingsPatch,
  'ai.models': z.null(),
  'ai.analyzeRun': z.object({ runId: Id, language: z.enum(['ko', 'en']) }),
  'ai.draftScenario': z.object({ prompt: z.string().trim().min(1).max(4000), language: z.enum(['ko', 'en']) }),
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
  scenario: Scenario;
  environment: Environment;
  defs: Definitions;
}

export interface Responses {
  'catalog.manifests': AdapterManifest[];
  'entity.list': EntityOf<EntityKind>[];
  'entity.save': EntityOf<EntityKind>;
  'entity.remove': null;
  'scenario.validate': GraphIssue[];
  'mapping.preview': PreviewResult;
  'schema.preview': PreviewResult;
  'channel.test': TestResult;
  'simulator.start': null;
  'simulator.stop': null;
  'simulator.list': SimulatorInfo[];
  'run.start': { runId: string };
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
  'ai.draftScenario': { scenario: Scenario; issues: GraphIssue[] };
  'sample.install': { scenarioIds: string[] };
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
  'run.finished': { runId: string; status: RunStatus; error: string };
  'endpoint.status': { channelId: string; side: 'peer' | 'system'; state: string; reason: string };
  'host.status': { state: 'ready' | 'restarting' | 'failed'; reason: string };
}
export type EventName = keyof Events;
export const EVENT_NAMES: EventName[] = ['run.progress', 'run.finished', 'endpoint.status', 'host.status'];

export type IpcResult<T> =
  { ok: true; data: T } | { ok: false; error: { code: string; message: string; issues?: unknown } };

export interface FlowCraftApi {
  invoke<K extends RequestName>(name: K, input: RequestInput<K>): Promise<IpcResult<Responses[K]>>;
  on<K extends EventName>(name: K, listener: (data: Events[K]) => void): () => void;
}
