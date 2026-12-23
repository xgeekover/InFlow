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

export const FILE_OPERATIONS = ['read', 'write', 'append', 'list', 'exists', 'copy', 'move', 'delete'] as const;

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
    /** Which messages count. Empty: all of them. */
    fromWhere: ConditionGroup.default({ all: true, items: [] }),
    toWhere: ConditionGroup.default({ all: true, items: [] }),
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

  // ---- business steps ---------------------------------------------------------------------
  file: z.object({
    operation: z.enum(FILE_OPERATIONS).default('write'),
    format: z.enum(['text', 'json', 'csv', 'xlsx']).default('csv'),
    /** Relative to the folder chosen in the settings. Nothing outside that folder can be reached. */
    path: z.string().max(1000).default(''),
    /** `copy` and `move`. */
    target: z.string().max(1000).default(''),
    content: z.string().max(200_000).default('{{last.payload}}'),
    delimiter: z.string().min(1).max(4).default(','),
    header: z.boolean().default(true),
    encoding: z.enum(['utf8', 'utf8bom', 'euc-kr']).default('utf8'),
    saveAs: z.string().max(60).default(''),
  }),
  workflow: z.object({
    workflowId: Id,
    input: z.record(z.string(), z.string()).default({}),
    /** Off: start it and go on without its result. */
    wait: z.boolean().default(true),
    timeoutMs: z.number().int().min(1).max(86_400_000).default(600_000),
    assertions: z.array(Assertion).max(100).default([]),
    saveAs: z.string().max(60).default(''),
  }),
  // ---- test steps that drive the other engines --------------------------------------------
  pipeline: z.object({
    pipelineId: Id,
    action: z.enum(['start', 'stop', 'drain', 'crash', 'fault', 'clear', 'check']).default('start'),
    /** `fault`: which source or output of the pipeline is disturbed. */
    targetNodeId: z.string().max(64).default(''),
    spec: FaultSpec.nullable().default(null),
    timeoutMs: z.number().int().min(1).max(3_600_000).default(30_000),
    assertions: z.array(Assertion).max(100).default([]),
    saveAs: z.string().max(60).default(''),
  }),
  line: z.object({
    lineId: Id,
    action: z.enum(['start', 'stop', 'wait', 'check']).default('start'),
    timeoutMs: z.number().int().min(1).max(86_400_000).default(300_000),
    assertions: z.array(Assertion).max(100).default([]),
    saveAs: z.string().max(60).default(''),
  }),
  load: z.object({
    loadTestId: Id,
    assertions: z.array(Assertion).max(100).default([]),
    saveAs: z.string().max(60).default(''),
  }),
  // ---- steps of an event stream -----------------------------------------------------------
  source: z.object({
    channelId: Id,
    /** Topic, node or address filter. Empty takes what the channel is set to receive. */
    address: z.string().max(1000).default(''),
    /** Where a replayable source begins when it has no saved position. */
    from: z.enum(['latest', 'earliest']).default('latest'),
    groupId: z.string().max(200).default(''),
    /** Open a server for the sender instead of connecting to it. Uses the channel's virtual settings. */
    listen: z.boolean().default(false),
    /** Only for sources that are asked rather than listened to, such as a database. */
    query: z.string().max(200_000).default(''),
    cursorField: z.string().max(200).default(''),
    /** Value of the cursor before anything was read. */
    cursorStart: z.string().max(200).default('0'),
    pollMs: z.number().int().min(50).max(3_600_000).default(1000),
    /** Sources that cannot be slowed down lose something when everything is full. */
    overflow: z.enum(['block', 'dropOldest', 'dropNewest']).default('block'),
  }),
  filter: z.object({ when: ConditionGroup.default({ all: true, items: [] }) }),
  transform: z.object({
    mappingId: Id.nullable().default(null),
    template: z.string().max(200_000).default('{{payload}}'),
  }),
  route: z.object({ when: ConditionGroup.default({ all: true, items: [] }) }),
  dedupe: z.object({
    key: z.string().max(300).default(''),
    size: z.number().int().min(1).max(1_000_000).default(10_000),
  }),
  window: z.object({
    key: z.string().max(300).default(''),
    by: z.enum(['count', 'time']).default('time'),
    count: z.number().int().min(1).max(1_000_000).default(100),
    ms: z.number().int().min(100).max(86_400_000).default(1000),
    /** Every key holds state in memory, so their number is limited. */
    maxKeys: z.number().int().min(1).max(100_000).default(1000),
    aggregates: z
      .array(
        z.object({
          as: z.string().trim().min(1).max(100),
          fn: z.enum(['count', 'sum', 'avg', 'min', 'max', 'first', 'last']),
          field: z.string().max(300).default(''),
        }),
      )
      .max(30)
      .default([{ as: 'count', fn: 'count', field: '' }]),
  }),
  throttle: z.object({ perSecond: z.number().min(0.1).max(1_000_000).default(100) }),
  sink: z.object({
    channelId: Id,
    operation: z.string().min(1).max(60),
    address: z.string().max(4000).default(''),
    params: ConfigRecord.default({}),
    headers: z.record(z.string(), z.string()).default({}),
    payload: z.string().max(200_000).default('{{payload}}'),
    batchSize: z.number().int().min(1).max(5000).default(200),
    lingerMs: z.number().int().min(0).max(10_000).default(5),
    /** Events with the same key always take the same lane, so they stay in order. */
    lanes: z.number().int().min(1).max(64).default(1),
    laneKey: z.string().max(300).default(''),
    timeoutMs: z.number().int().min(1).max(600_000).default(10_000),
    retry: Retry.default({ attempts: 5, delayMs: 200, backoff: 2 }),
    /** What happens to an event that the other side keeps refusing. */
    onExhausted: z.enum(['dlq', 'stop']).default('dlq'),
  }),
  trigger: z.object({
    workflowId: Id,
    /** One workflow run takes a batch of events, never one run per event at stream speed. */
    batchSize: z.number().int().min(1).max(5000).default(100),
    lingerMs: z.number().int().min(0).max(60_000).default(1000),
    maxPending: z.number().int().min(1).max(100).default(4),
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
    /** After a restart, a step that was cut off is repeated. Turn off for one that must never run twice. */
    repeatable: z.boolean().default(true),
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
  nodeOf('file'),
  nodeOf('workflow'),
  nodeOf('pipeline'),
  nodeOf('line'),
  nodeOf('load'),
  nodeOf('source'),
  nodeOf('filter'),
  nodeOf('transform'),
  nodeOf('route'),
  nodeOf('dedupe'),
  nodeOf('window'),
  nodeOf('throttle'),
  nodeOf('sink'),
  nodeOf('trigger'),
]);
export type FlowNode = z.infer<typeof FlowNode>;
export type NodeOf<K extends NodeKind> = Extract<FlowNode, { kind: K }>;
/** Output handles: `out` everywhere except condition and route (`true`/`false`) and loop (`body`/`done`). `error` is optional. */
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

/** Kinds of steps each designer offers. */
const COMMON_KINDS = [
  'start',
  'end',
  'action',
  'assert',
  'map',
  'set',
  'delay',
  'condition',
  'fork',
  'join',
  'loop',
] as const;
export const KINDS = {
  workflow: [...COMMON_KINDS, 'file', 'workflow'],
  scenario: [...COMMON_KINDS, 'file', 'workflow', 'expect', 'fault', 'verify', 'pipeline', 'line', 'load'],
  pipeline: ['source', 'filter', 'transform', 'route', 'dedupe', 'window', 'throttle', 'sink', 'trigger'],
} as const satisfies Record<string, readonly NodeKind[]>;
export type GraphType = keyof typeof KINDS;

export const Schedule = z.object({
  id: Id,
  enabled: z.boolean().default(true),
  kind: z.enum(['cron', 'interval']).default('cron'),
  /** Five or six fields, evaluated in `timezone`. */
  cron: z.string().max(200).default('0 9 * * 1-5'),
  timezone: z.string().max(60).default(''),
  everyMs: z.number().int().min(1000).max(31_536_000_000).default(60_000),
  /** What to do about times that passed while the app was closed. */
  missed: z.enum(['skip', 'once']).default('skip'),
  input: z.record(z.string(), z.string()).default({}),
});
export type Schedule = z.infer<typeof Schedule>;

export const Workflow = z.object({
  id: Id,
  name: Name,
  description: z.string().max(4000).default(''),
  environmentId: Id.nullable().default(null),
  variables: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().min(1000).max(604_800_000).default(3_600_000),
  /** Runs of this workflow at the same time. More wait in line, up to `maxQueued`. */
  maxConcurrent: z.number().int().min(1).max(500).default(10),
  maxQueued: z.number().int().min(0).max(100_000).default(1000),
  onRestart: z.enum(['resume', 'abort']).default('resume'),
  schedules: z.array(Schedule).max(20).default([]),
  /** Result handed to whoever started it. Empty gives the last value. */
  output: z.string().max(200_000).default(''),
  graph: FlowGraph,
});
export type Workflow = z.infer<typeof Workflow>;

export const Pipeline = z.object({
  id: Id,
  name: Name,
  description: z.string().max(4000).default(''),
  environmentId: Id.nullable().default(null),
  variables: z.record(z.string(), z.string()).default({}),
  /** Starts together with the app. */
  autoStart: z.boolean().default(false),
  /** Parallel readers. Only a source that is split into partitions can use more than one. */
  workers: z.number().int().min(1).max(16).default(1),
  /** Events waiting in memory between two stages. A full queue slows down the stage before it. */
  queueSize: z.number().int().min(10).max(100_000).default(1000),
  memoryMb: z.number().int().min(64).max(8192).default(512),
  /** Events kept on disk for sources that cannot be read again, until they are processed. */
  inboxSize: z.number().int().min(100).max(10_000_000).default(100_000),
  /** Processed events stay this long, so they can be processed again. */
  retentionHours: z.number().min(0).max(8760).default(24),
  dlqSize: z.number().int().min(1).max(10_000_000).default(100_000),
  commitMs: z.number().int().min(50).max(60_000).default(500),
  /** Share of events whose way through the pipeline is recorded. */
  traceSample: z.number().min(0).max(1).default(0.01),
  graph: FlowGraph,
});
export type Pipeline = z.infer<typeof Pipeline>;

export const Side = z.enum(['peer', 'system']);
export type Side = z.infer<typeof Side>;

export const STATION_KINDS = ['source', 'conveyor', 'machine', 'robot', 'inspection', 'buffer', 'sink'] as const;
export const StationEvent = z.object({
  on: z.enum(['enter', 'start', 'done', 'exit', 'down', 'up', 'reject', 'status']),
  channelId: Id,
  /** `system`: the station is this simulated system. `peer`: the station calls it, as a client. */
  actor: Side.default('system'),
  operation: z.string().max(60).default(''),
  address: z.string().max(1000).default(''),
  payload: z.string().max(200_000).default(''),
});
export type StationEvent = z.infer<typeof StationEvent>;
export const Station = z.object({
  id: Id,
  name: Name,
  kind: z.enum(STATION_KINDS),
  /** Machine and robot: time for one item. Conveyor: travel time. Source: time between items. */
  cycleMs: z.number().int().min(1).max(3_600_000).default(1000),
  jitter: z.number().min(0).max(1).default(0.1),
  /** Items inside at the same time. */
  capacity: z.number().int().min(1).max(10_000).default(1),
  /** Mean time between failures and mean time to repair. 0 means it never fails. */
  mtbfMs: z.number().int().min(0).max(604_800_000).default(0),
  mttrMs: z.number().int().min(0).max(604_800_000).default(5000),
  rejectRate: z.number().min(0).max(1).default(0),
  statusMs: z.number().int().min(0).max(3_600_000).default(0),
  /** The station waits for this message about the item before it starts, as a real one waits for the MES. */
  permit: z
    .object({
      channelId: Id,
      /** Whose incoming messages count: those of the simulated system, or of a client. */
      side: Side.default('system'),
      address: z.string().max(1000).default(''),
      /** Path in the message that holds the item ID. */
      itemKey: z.string().max(300).default('itemId'),
      timeoutMs: z.number().int().min(100).max(3_600_000).default(30_000),
    })
    .nullable()
    .default(null),
  events: z.array(StationEvent).max(20).default([]),
});
export type Station = z.infer<typeof Station>;
export const Line = z.object({
  id: Id,
  name: Name,
  description: z.string().max(4000).default(''),
  /** Items to make. 0 keeps going until it is stopped. */
  items: z.number().int().min(0).max(10_000_000).default(100),
  /** 1 is real time. */
  speed: z.number().min(0.1).max(100).default(1),
  /** The same seed gives the same failures and rejects again. */
  seed: z.number().int().min(0).max(2_147_483_647).default(1),
  itemId: z.string().max(500).default('{{line}}-{{$seq 6}}'),
  attributes: z.record(z.string(), z.string()).default({}),
  /** In the order in which items pass through them. */
  stations: z.array(Station).max(200).default([]),
});
export type Line = z.infer<typeof Line>;

export const LoadStage = z.object({
  seconds: z.number().int().min(1).max(604_800),
  /** Events or runs per second at the end of the stage; the rate moves there in a straight line. */
  rate: z.number().min(0).max(1_000_000),
});
export const LoadTest = z.object({
  id: Id,
  name: Name,
  description: z.string().max(4000).default(''),
  target: z.enum(['channel', 'workflow']).default('channel'),
  channelId: Id.nullable().default(null),
  operation: z.string().max(60).default(''),
  address: z.string().max(4000).default(''),
  params: ConfigRecord.default({}),
  headers: z.record(z.string(), z.string()).default({}),
  payload: z.string().max(200_000).default('{"seq": {{seq}}, "sentAt": {{sentAt}}}'),
  workflowId: Id.nullable().default(null),
  input: z.record(z.string(), z.string()).default({}),
  startRate: z.number().min(0).max(1_000_000).default(0),
  stages: z
    .array(LoadStage)
    .min(1)
    .max(50)
    .default([{ seconds: 30, rate: 100 }]),
  workers: z.number().int().min(1).max(16).default(1),
  connections: z.number().int().min(1).max(1000).default(1),
  batchSize: z.number().int().min(1).max(5000).default(1),
  /** Requests on the way at the same time. When it is reached, the test says it could not keep the rate. */
  maxInFlight: z.number().int().min(1).max(100_000).default(1000),
  /** Listens at the far end and compares: nothing lost, nothing twice, and how long the whole way took. */
  measure: z
    .object({
      channelId: Id,
      address: z.string().max(1000).default(''),
      seqPath: z.string().max(300).default('seq'),
      sentAtPath: z.string().max(300).default('sentAt'),
      waitMs: z.number().int().min(0).max(600_000).default(10_000),
    })
    .nullable()
    .default(null),
  limits: z
    .object({
      minRate: z.number().min(0).default(0),
      maxP95Ms: z.number().min(0).default(0),
      maxP99Ms: z.number().min(0).default(0),
      maxErrorRate: z.number().min(0).max(1).default(0.01),
      maxLost: z.number().int().min(0).default(0),
      maxDuplicates: z.number().int().min(0).default(0),
    })
    .default({ minRate: 0, maxP95Ms: 0, maxP99Ms: 0, maxErrorRate: 0.01, maxLost: 0, maxDuplicates: 0 }),
});
export type LoadTest = z.infer<typeof LoadTest>;

export const ENTITIES = {
  systems: System,
  channels: Channel,
  schemas: MessageSchema,
  interfaces: InterfaceDef,
  mappings: Mapping,
  environments: Environment,
  scenarios: Scenario,
  workflows: Workflow,
  pipelines: Pipeline,
  lines: Line,
  loadTests: LoadTest,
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

export type RunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'aborted';
/** Everything that is carried out has the same kind of record, so history and traces work alike. */
export const RUN_KINDS = ['scenario', 'workflow', 'pipeline', 'load', 'line'] as const;
export type RunKind = (typeof RUN_KINDS)[number];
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
  /** It failed, and the flow goes on along the path that was drawn for that. */
  handled?: boolean;
}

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
  latency: LatencySummary;
  /** Figures that only one kind of run has. */
  metrics?: Record<string, number>;
  /** What a workflow handed back. */
  output?: unknown;
}
export interface LatencySummary {
  count: number;
  avg: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}
export interface RunRecord {
  id: string;
  kind: RunKind;
  /** Who started it: the user, a schedule, another run or a stream. */
  origin: string;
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
