import type { ProtocolAdapter } from '../../src/core/port.ts';
import { EndpointRuntime } from '../../src/engine/endpoint-runtime.ts';
import { EndpointPool } from '../../src/host/endpoint-pool.ts';
import { RunSession } from '../../src/host/run-session.ts';
import type { StorageClient } from '../../src/host/storage-client.ts';
import {
  Channel,
  Environment,
  Mapping,
  MessageSchema,
  type RunSummary,
  type Scenario,
  type StepResult,
  System,
  type TraceMessage,
} from '../../src/shared/model.ts';

export interface BenchOptions {
  adapters: ProtocolAdapter[];
  channels: (Partial<Channel> & { id: string; protocol: string })[];
  schemas?: unknown[];
  mappings?: unknown[];
  environment?: Partial<Environment>;
  resolveSecrets?: (ids: string[]) => Promise<Record<string, string>>;
}

/** Runs a scenario with the real session, pool and runtime, but without Workers or a database. */
export async function bench(options: BenchOptions, scenario: Scenario, onSession?: (s: RunSession) => void) {
  const traces: TraceMessage[] = [];
  const steps: StepResult[] = [];
  let summary: RunSummary | null = null;
  let session!: RunSession;
  const adapter = (p: string) => options.adapters.find((a) => a.manifest.protocol === p)!;
  const channels = options.channels.map((c) =>
    Channel.parse({ name: c.id, systemId: `sys-${c.id}`, realConfig: {}, virtualConfig: {}, ...c }),
  );
  const pool = new EndpointPool({
    manifest: (p) => adapter(p).manifest,
    peerConfig: (_, c) => c,
    resolveSecrets:
      options.resolveSecrets ?? (async (ids) => Object.fromEntries(ids.map((id) => [id, `secret-${id}`]))),
    create: (spec, events) => new EndpointRuntime(spec, adapter(spec.channel.protocol), events),
    onTrace: (m) => session.onTrace(m),
    onState: () => {},
    dataDir: '/tmp',
  });
  const storage = {
    append: async (_: string, t: TraceMessage[], s: StepResult[]) => {
      traces.push(...t);
      steps.push(...s);
    },
    finishRun: async (_i: string, _s: string, _f: number, sum: RunSummary) => {
      summary = sum;
    },
  } as unknown as StorageClient;
  session = new RunSession({
    runId: 'run',
    scenario,
    environment: Environment.parse({ id: 'env', name: 'env', mode: 'simulation', ...options.environment }),
    defs: {
      systems: channels.map((c) => System.parse({ id: c.systemId, name: c.systemId, role: 'X' })),
      channels,
      schemas: (options.schemas ?? []).map((s) => MessageSchema.parse(s)),
      interfaces: [],
      mappings: (options.mappings ?? []).map((m) => Mapping.parse(m)),
    },
    manifest: (p) => adapter(p).manifest,
    pool,
    storage,
    progress: () => {},
  });
  onSession?.(session);
  const result = await session.run();
  await pool.closeAll();
  const of = (id: string) => steps.filter((s) => s.nodeId === id);
  return { ...result, traces, steps, of, summary: summary! as RunSummary };
}

export const rule = (address: string, actions: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
  id: `r-${address || 'any'}-${JSON.stringify(extra).length}`,
  name: 'rule',
  address,
  actions,
  ...extra,
});
export const behavior = (...rules: unknown[]) =>
  ({ behavior: { rules, generators: [], initialState: {} } }) as unknown as Partial<Channel>;
