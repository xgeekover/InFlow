import { z } from 'zod';

/** Definitions the user edits. Stored as JSON and validated on every read and write. */

export const Id = z.string().min(1).max(64);
const Name = z.string().trim().min(1).max(120);
export const Json: z.ZodType<unknown> = z.unknown();

/** Adapter configuration. A secret field holds `{ $secret: id }`, never the value. */
export const ConfigValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.object({ $secret: Id })]);
export const ConfigRecord = z.record(z.string(), ConfigValue);
export type ConfigRecord = z.infer<typeof ConfigRecord>;

export const COMPARATORS = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'notContains',
  'matches',
  'exists',
  'notExists',
  'in',
  'type',
] as const;
export const Condition = z.object({
  left: z.string().max(2000),
  op: z.enum(COMPARATORS),
  right: z.string().max(4000).default(''),
});
export type Condition = z.infer<typeof Condition>;
export const ConditionGroup = z.object({ all: z.boolean().default(true), items: z.array(Condition).default([]) });
export type ConditionGroup = z.infer<typeof ConditionGroup>;

export const Codec = z.object({
  format: z.enum(['json', 'text', 'hex', 'schema']).default('json'),
  /** Used when format is `schema` (fixed-length or delimited messages). */
  schemaId: Id.nullable().default(null),
  encoding: z.enum(['utf8', 'latin1', 'euc-kr']).default('utf8'),
});
export type Codec = z.infer<typeof Codec>;

export const Correlation = z.object({
  source: z.enum(['header', 'payload', 'none']).default('header'),
  key: z.string().max(200).default('x-correlation-id'),
});
export type Correlation = z.infer<typeof Correlation>;

export const RuleAction = z.object({
  type: z.enum(['reply', 'send', 'setState']),
  /** Operation name for `send`; empty means the adapter's default. */
  operation: z.string().max(60).default(''),
  address: z.string().max(1000).default(''),
  status: z.string().max(20).default(''),
  headers: z.record(z.string(), z.string()).default({}),
  payload: z.string().max(200_000).default(''),
  mappingId: Id.nullable().default(null),
  delayMs: z.number().int().min(0).max(600_000).default(0),
  stateKey: z.string().max(100).default(''),
});
export type RuleAction = z.infer<typeof RuleAction>;
export const SimRule = z.object({
  id: Id,
  name: Name,
  enabled: z.boolean().default(true),
  /** Glob on `METHOD path`, topic or node id. Empty matches everything. */
  address: z.string().max(500).default(''),
  when: ConditionGroup.default({ all: true, items: [] }),
  actions: z.array(RuleAction).max(20).default([]),
});
export type SimRule = z.infer<typeof SimRule>;
export const Generator = z.object({
  id: Id,
  name: Name,
  enabled: z.boolean().default(true),
  intervalMs: z.number().int().min(10).max(86_400_000),
  operation: z.string().max(60).default(''),
  address: z.string().max(1000).default(''),
  payload: z.string().max(200_000).default(''),
});
export type Generator = z.infer<typeof Generator>;
export const Behavior = z.object({
  rules: z.array(SimRule).max(200).default([]),
  generators: z.array(Generator).max(50).default([]),
  initialState: z.record(z.string(), z.string()).default({}),
});
export type Behavior = z.infer<typeof Behavior>;

export const System = z.object({
  id: Id,
  name: Name,
  role: z.string().trim().min(1).max(40),
  description: z.string().max(2000).default(''),
});
export type System = z.infer<typeof System>;

export const Channel = z.object({
  id: Id,
  systemId: Id,
  name: Name,
  protocol: z.string().min(1).max(40),
  realConfig: ConfigRecord.nullable().default(null),
  virtualConfig: ConfigRecord.nullable().default(null),
  codec: Codec.default({ format: 'json', schemaId: null, encoding: 'utf8' }),
  correlation: Correlation.default({ source: 'header', key: 'x-correlation-id' }),
  behavior: Behavior.default({ rules: [], generators: [], initialState: {} }),
});
export type Channel = z.infer<typeof Channel>;

export const FIELD_TYPES = ['string', 'integer', 'number', 'boolean', 'datetime', 'object', 'array'] as const;
export const SchemaField = z.object({
  path: z.string().trim().min(1).max(300),
  type: z.enum(FIELD_TYPES),
  required: z.boolean().default(false),
  description: z.string().max(500).default(''),
  /** Character length for fixed-length messages, maximum length otherwise. */
  length: z.number().int().positive().max(100_000).nullable().default(null),
  min: z.number().nullable().default(null),
  max: z.number().nullable().default(null),
  enumValues: z.array(z.string()).default([]),
  pattern: z.string().max(500).default(''),
});
export type SchemaField = z.infer<typeof SchemaField>;
export const MessageSchema = z.object({
  id: Id,
  name: Name,
  format: z.enum(['json', 'fixed', 'delimited', 'text']).default('json'),
  delimiter: z.string().max(5).default('|'),
  fields: z.array(SchemaField).max(1000).default([]),
  sample: z.string().max(200_000).default(''),
});
export type MessageSchema = z.infer<typeof MessageSchema>;

export const InterfaceDef = z.object({
  id: Id,
  name: Name,
  description: z.string().max(2000).default(''),
  sourceSystemId: Id,
  targetSystemId: Id,
  channelId: Id,
  operation: z.string().max(60),
  address: z.string().max(1000).default(''),
  params: ConfigRecord.default({}),
  headers: z.record(z.string(), z.string()).default({}),
  payload: z.string().max(200_000).default(''),
  requestSchemaId: Id.nullable().default(null),
  responseSchemaId: Id.nullable().default(null),
});
export type InterfaceDef = z.infer<typeof InterfaceDef>;

export const TRANSFORMS = [
  'none',
  'string',
  'number',
  'boolean',
  'upper',
  'lower',
  'trim',
  'padStart',
  'padEnd',
  'date',
  'lookup',
  'default',
] as const;
export const MappingRule = z.object({
  target: z.string().trim().min(1).max(300),
  /** Source path, or a template when it contains `{{`. */
  source: z.string().max(2000).default(''),
  transform: z.enum(TRANSFORMS).default('none'),
  arg: z.string().max(2000).default(''),
});
export type MappingRule = z.infer<typeof MappingRule>;
export const Mapping = z.object({
  id: Id,
  name: Name,
  sourceSchemaId: Id.nullable().default(null),
  targetSchemaId: Id.nullable().default(null),
  rules: z.array(MappingRule).max(1000).default([]),
});
export type Mapping = z.infer<typeof Mapping>;

export const MODES = ['real', 'simulation', 'hybrid'] as const;
export type Mode = (typeof MODES)[number];
export const Binding = z.enum(['real', 'virtual']);
export type Binding = z.infer<typeof Binding>;
export const Environment = z.object({
  id: Id,
  name: Name,
  mode: z.enum(MODES),
  /** Used in hybrid mode. A system without an entry is virtual. */
  bindings: z.record(Id, Binding).default({}),
  variables: z.record(z.string(), z.string()).default({}),
});
export type Environment = z.infer<typeof Environment>;

export const Assertion = Condition.extend({ name: z.string().max(200).default('') });
export type Assertion = z.infer<typeof Assertion>;

export const FAULT_KINDS = ['delay', 'drop', 'duplicate', 'corrupt', 'error', 'disconnect'] as const;
export const FaultSpec = z.object({
  kind: z.enum(FAULT_KINDS),
  direction: z.enum(['in', 'out', 'both']).default('both'),
  /** delay: added time. disconnect: how long the endpoint stays down. */
  ms: z.number().int().min(0).max(600_000).default(0),
  jitterMs: z.number().int().min(0).max(600_000).default(0),
  copies: z.number().int().min(1).max(100).default(1),
  corruptMode: z.enum(['truncate', 'garble', 'field']).default('garble'),
  field: z.string().max(300).default(''),
  value: z.string().max(4000).default(''),
  status: z.string().max(20).default('500'),
  probability: z.number().min(0).max(1).default(1),
  /** Stop after this many affected messages. 0 means no limit. */
  limit: z.number().int().min(0).default(0),
});
export type FaultSpec = z.infer<typeof FaultSpec>;

export const Retry = z.object({
  attempts: z.number().int().min(1).max(100).default(1),
  delayMs: z.number().int().min(0).max(600_000).default(500),
  backoff: z.number().min(1).max(10).default(1),
});
export type Retry = z.infer<typeof Retry>;
export const Poll = z.object({
  intervalMs: z.number().int().min(10).max(600_000).default(500),
  timeoutMs: z.number().int().min(0).max(3_600_000).default(0),
});

export const NODE_DATA = {
  start: z.object({}),
  end: z.object({ outcome: z.enum(['auto', 'fail']).default('auto') }),
  action: z.object({
    channelId: Id,
    interfaceId: Id.nullable().default(null),
    operation: z.string().min(1).max(60),
    /** `peer` talks to the system; `system` acts as the system, which only a simulator can do. */
    actor: z.enum(['peer', 'system']).default('peer'),
    address: z.string().max(4000).default(''),
    params: ConfigRecord.default({}),
    headers: z.record(z.string(), z.string()).default({}),
    payload: z.string().max(200_000).default(''),
    timeoutMs: z.number().int().min(1).max(3_600_000).default(10_000),
    retry: Retry.default({ attempts: 1, delayMs: 500, backoff: 1 }),
    /** Repeat until every assertion passes. Used for checks against a database. */
    poll: Poll.default({ intervalMs: 500, timeoutMs: 0 }),
    responseSchemaId: Id.nullable().default(null),
    assertions: z.array(Assertion).max(100).default([]),
    saveAs: z.string().max(60).default(''),
  }),
  expect: z.object({
    channelId: Id,
    observe: z.enum(['received', 'emitted']).default('received'),
    address: z.string().max(1000).default(''),
    where: ConditionGroup.default({ all: true, items: [] }),
    count: z.number().int().min(1).max(1_000_000).default(1),
    timeoutMs: z.number().int().min(1).max(3_600_000).default(10_000),
    matchCorrelation: z.boolean().default(true),
    schemaId: Id.nullable().default(null),
    assertions: z.array(Assertion).max(100).default([]),
    saveAs: z.string().max(60).default(''),
  }),
  assert: z.object({ assertions: z.array(Assertion).max(100).default([]) }),
  map: z.object({
    mappingId: Id,
    input: z.string().max(2000).default('{{last.payload}}'),
    saveAs: z.string().min(1).max(60).default('mapped'),
  }),
  set: z.object({ values: z.record(z.string(), z.string()).default({}) }),
  delay: z.object({ ms: z.number().int().min(0).max(3_600_000).default(1000) }),
  fault: z.object({
    channelId: Id,
    action: z.enum(['inject', 'clear']).default('inject'),
    spec: FaultSpec.nullable().default(null),
  }),
  verify: z.object({
    /** Compares what left `from` with what arrived at `to`. */
    fromChannelId: Id,
    toChannelId: Id,
    fromAddress: z.string().max(1000).default(''),
    toAddress: z.string().max(1000).default(''),
    fromSide: z.enum(['received', 'emitted', 'sent']).default('sent'),
    toSide: z.enum(['received', 'emitted']).default('received'),
    /** Path of the key in each message. Empty uses the correlation ID. */
    fromKey: z.string().max(300).default(''),
    toKey: z.string().max(300).default(''),
    maxMissing: z.number().int().min(0).default(0),
    maxDuplicates: z.number().int().min(0).default(0),
    ordered: z.boolean().default(false),
    maxLatencyMs: z.number().min(0).default(0),
    percentile: z.number().min(1).max(100).default(95),
    timeoutMs: z.number().int().min(0).max(3_600_000).default(10_000),
  }),
  condition: z.object({ when: ConditionGroup.default({ all: true, items: [] }) }),
  fork: z.object({}),
  join: z.object({}),
  loop: z.object({
    kind: z.enum(['count', 'each', 'while']).default('count'),
    count: z.number().int().min(0).max(1_000_000).default(1),
    list: z.string().max(4000).default(''),
    when: ConditionGroup.default({ all: true, items: [] }),
    maxIterations: z.number().int().min(1).max(1_000_000).default(1000),
    concurrency: z.number().int().min(1).max(500).default(1),
    /** Give every iteration its own correlation ID. */
    newCorrelation: z.boolean().default(true),
  }),
} as const;
export type NodeKind = keyof typeof NODE_DATA;
export type NodeData<K extends NodeKind> = z.infer<(typeof NODE_DATA)[K]>;

const nodeOf = <K extends NodeKind>(kind: K) =>
  z.object({
    id: Id,
    kind: z.literal(kind),
    label: z.string().max(120).default(''),
    x: z.number().default(0),
    y: z.number().default(0),
    /** Keep going after this node fails. The run still ends as failed. */
    continueOnFail: z.boolean().default(false),
    data: NODE_DATA[kind],
  });
export const FlowNode = z.discriminatedUnion('kind', [
  nodeOf('start'),
  nodeOf('end'),
  nodeOf('action'),
  nodeOf('expect'),
  nodeOf('assert'),
  nodeOf('map'),
  nodeOf('set'),
  nodeOf('delay'),
  nodeOf('fault'),
  nodeOf('verify'),
  nodeOf('condition'),
  nodeOf('fork'),
  nodeOf('join'),
  nodeOf('loop'),
]);
export type FlowNode = z.infer<typeof FlowNode>;
export type NodeOf<K extends NodeKind> = Extract<FlowNode, { kind: K }>;
/** Output handles: `out` everywhere except condition (`true`/`false`) and loop (`body`/`done`). */
export const FlowEdge = z.object({ id: Id, source: Id, target: Id, handle: z.string().max(20).default('out') });
export type FlowEdge = z.infer<typeof FlowEdge>;
export const FlowGraph = z.object({ nodes: z.array(FlowNode).max(2000), edges: z.array(FlowEdge).max(4000) });
export type FlowGraph = z.infer<typeof FlowGraph>;

export const Scenario = z.object({
  id: Id,
  name: Name,
  description: z.string().max(4000).default(''),
  variables: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().min(1000).max(86_400_000).default(600_000),
  graph: FlowGraph,
});
export type Scenario = z.infer<typeof Scenario>;

export const ENTITIES = {
  systems: System,
  channels: Channel,
  schemas: MessageSchema,
  interfaces: InterfaceDef,
  mappings: Mapping,
  environments: Environment,
  scenarios: Scenario,
} as const;
export type EntityKind = keyof typeof ENTITIES;
export type EntityOf<K extends EntityKind> = z.infer<(typeof ENTITIES)[K]>;
export const ENTITY_KINDS = Object.keys(ENTITIES) as EntityKind[];

/** Everything a run needs, read once when it starts. */
export interface Definitions {
  systems: System[];
  channels: Channel[];
  schemas: MessageSchema[];
  interfaces: InterfaceDef[];
  mappings: Mapping[];
}

export type RunStatus = 'running' | 'passed' | 'failed' | 'cancelled' | 'aborted';
export type StepStatus = 'running' | 'passed' | 'failed' | 'skipped';

export interface AssertionResult {
  name: string;
  passed: boolean;
  expected: string;
  actual: string;
}
export interface StepResult {
  nodeId: string;
  kind: NodeKind;
  label: string;
  iteration: string;
  status: StepStatus;
  startedAt: number;
  durationMs: number;
  attempts: number;
  correlationId: string;
  message: string;
  assertions: AssertionResult[];
  data?: unknown;
}

export type Side = 'peer' | 'system';
export interface TraceMessage {
  runId: string;
  correlationId: string;
  systemId: string;
  channelId: string;
  protocol: string;
  side: Side;
  direction: 'in' | 'out';
  /** `response` marks the answer to an earlier request on the same endpoint. */
  phase: 'message' | 'response';
  operation: string;
  address: string;
  status: string;
  headers: Record<string, string>;
  payload: unknown;
  size: number;
  /** Epoch milliseconds with sub-millisecond precision. */
  ts: number;
  durationMs: number;
  error: string;
  faults: string[];
}

export interface RunSummary {
  steps: { total: number; passed: number; failed: number; skipped: number };
  assertions: { total: number; failed: number };
  messages: number;
  firstError: string;
  latency: { count: number; avg: number; p50: number; p95: number; p99: number; max: number };
}
export interface RunRecord {
  id: string;
  scenarioId: string;
  scenarioName: string;
  environmentId: string;
  environmentName: string;
  mode: Mode;
  status: RunStatus;
  startedAt: number;
  finishedAt: number | null;
  summary: RunSummary | null;
}
