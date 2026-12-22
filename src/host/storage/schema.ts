import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

const json = (name: string) => text(name, { mode: 'json' });

export const systems = sqliteTable('systems', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  role: text('role').notNull(),
  description: text('description').notNull(),
});
export const channels = sqliteTable('channels', {
  id: text('id').primaryKey(),
  systemId: text('system_id')
    .notNull()
    .references(() => systems.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  protocol: text('protocol').notNull(),
  realConfig: json('real_config'),
  virtualConfig: json('virtual_config'),
  codec: json('codec').notNull(),
  correlation: json('correlation').notNull(),
  behavior: json('behavior').notNull(),
});
export const messageSchemas = sqliteTable('message_schemas', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  format: text('format').notNull(),
  definition: json('definition').notNull(),
});
export const interfaces = sqliteTable('interfaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sourceSystemId: text('source_system_id')
    .notNull()
    .references(() => systems.id, { onDelete: 'cascade' }),
  targetSystemId: text('target_system_id')
    .notNull()
    .references(() => systems.id, { onDelete: 'cascade' }),
  channelId: text('channel_id')
    .notNull()
    .references(() => channels.id, { onDelete: 'cascade' }),
  requestSchemaId: text('request_schema_id').references(() => messageSchemas.id, { onDelete: 'set null' }),
  responseSchemaId: text('response_schema_id').references(() => messageSchemas.id, { onDelete: 'set null' }),
  definition: json('definition').notNull(),
});
export const mappings = sqliteTable('mappings', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sourceSchemaId: text('source_schema_id').references(() => messageSchemas.id, { onDelete: 'set null' }),
  targetSchemaId: text('target_schema_id').references(() => messageSchemas.id, { onDelete: 'set null' }),
  rules: json('rules').notNull(),
});
export const environments = sqliteTable('environments', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  mode: text('mode').notNull(),
  bindings: json('bindings').notNull(),
  variables: json('variables').notNull(),
});
export const scenarios = sqliteTable('scenarios', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull(),
  variables: json('variables').notNull(),
  timeoutMs: integer('timeout_ms').notNull(),
  graph: json('graph').notNull(),
});
/** No foreign key to scenarios: history stays when a scenario is deleted. */
export const runs = sqliteTable(
  'runs',
  {
    id: text('id').primaryKey(),
    scenarioId: text('scenario_id').notNull(),
    scenarioName: text('scenario_name').notNull(),
    environmentId: text('environment_id').notNull(),
    environmentName: text('environment_name').notNull(),
    mode: text('mode').notNull(),
    status: text('status').notNull(),
    startedAt: integer('started_at').notNull(),
    finishedAt: integer('finished_at'),
    summary: json('summary'),
    snapshot: json('snapshot').notNull(),
  },
  (t) => [index('runs_started').on(t.startedAt)],
);
export const stepResults = sqliteTable(
  'step_results',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    nodeId: text('node_id').notNull(),
    kind: text('kind').notNull(),
    label: text('label').notNull(),
    iteration: text('iteration').notNull(),
    status: text('status').notNull(),
    startedAt: integer('started_at').notNull(),
    durationMs: real('duration_ms').notNull(),
    attempts: integer('attempts').notNull(),
    correlationId: text('correlation_id').notNull(),
    message: text('message').notNull(),
    detail: json('detail').notNull(),
  },
  (t) => [index('steps_run').on(t.runId, t.seq)],
);
export const traceMessages = sqliteTable(
  'trace_messages',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    correlationId: text('correlation_id').notNull(),
    systemId: text('system_id').notNull(),
    channelId: text('channel_id').notNull(),
    protocol: text('protocol').notNull(),
    side: text('side').notNull(),
    direction: text('direction').notNull(),
    phase: text('phase').notNull(),
    operation: text('operation').notNull(),
    address: text('address').notNull(),
    status: text('status').notNull(),
    headers: json('headers').notNull(),
    payload: text('payload').notNull(),
    size: integer('size').notNull(),
    ts: real('ts').notNull(),
    durationMs: real('duration_ms').notNull(),
    error: text('error').notNull(),
    faults: json('faults').notNull(),
  },
  (t) => [index('trace_run').on(t.runId, t.ts), index('trace_correlation').on(t.runId, t.correlationId)],
);
export const secrets = sqliteTable('secrets', {
  id: text('id').primaryKey(),
  label: text('label').notNull(),
  ciphertext: text('ciphertext').notNull(),
});
export const settings = sqliteTable('settings', { key: text('key').primaryKey(), value: json('value') });
