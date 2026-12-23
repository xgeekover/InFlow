import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Endpoint, Operation, OperationResult, ProtocolAdapter } from '../../src/core/port.ts';
import type { ErrorCount } from '../../src/core/tally.ts';
import { Channel, Pipeline, type TraceMessage } from '../../src/shared/model.ts';
import { PipelineRuntime } from '../../src/stream/pipeline.ts';
import type { PipelineJob, StreamStats } from '../../src/stream/types.ts';

/** A log and a target in memory, whose behavior a test decides. */
export function memoryWorld() {
  const partitions: { payload: unknown; ts: number; headers?: Record<string, string> }[][] = [[]];
  const committed = new Map<string, number>();
  const delivered: { payload: unknown; address: string; headers: Record<string, string> }[] = [];
  const batches: number[] = [];
  const world = {
    partitions,
    committed,
    delivered,
    batches,
    /** Called before a delivery. May throw or return errors. */
    receive: null as null | ((ops: Operation[]) => Promise<(OperationResult | Error)[] | undefined>),
    open: null as null | (() => void),
    /** Records handed out, to see how far a source reads ahead. */
    handed: 0,
    lost: null as null | ((reason: string) => void),
    push: (n: number, make: (i: number) => unknown = (i) => ({ id: i }), partition = 0) => {
      while (partitions.length <= partition) partitions.push([]);
      const from = partitions[partition]!.length;
      for (let i = 0; i < n; i++) partitions[partition]!.push({ payload: make(from + i), ts: Date.now() });
    },
  };
  const manifest = {
    protocol: 'memory',
    label: 'Memory',
    simulator: 'none' as const,
    sharedMedium: false,
    headers: true,
    payload: 'native' as const,
    reply: 'send' as const,
    systemOperation: '',
    source: { kind: 'log' as const, partitions: true, listens: false, connects: true, waits: true },
    clientFields: [],
    simulatorFields: [],
    operations: [
      {
        name: 'put',
        label: { ko: 'put', en: 'put' },
        actors: ['peer' as const],
        params: [],
        hasPayload: true,
        addressLabel: null,
      },
    ],
  };
  const adapter = {
    manifest,
    createClient: (_: unknown, ctx: { lost(r: string): void }): Endpoint => ({
      open: async () => {
        world.open?.();
        world.lost = ctx.lost;
      },
      close: async () => {},
      execute: async (op: Operation) => (await deliver([op]))[0] as OperationResult,
      executeBatch: (ops: Operation[]) => deliver(ops),
    }),
    createLog: () => {
      const cursor = new Map<number, number>();
      return {
        open: async () => {
          for (const p of partitions.keys()) cursor.set(p, committed.get(`${p}`) ?? 0);
        },
        read: async (max: number, waitMs: number) => {
          const out = [];
          for (const [p, items] of partitions.entries()) {
            let at = cursor.get(p) ?? 0;
            while (out.length < max && at < items.length) {
              const m = items[at]!;
              out.push({
                operation: 'message',
                address: 'log',
                headers: m.headers ?? {},
                payload: m.payload,
                key: '',
                partition: `${p}`,
                position: `${at++}`,
                ts: m.ts,
              });
            }
            cursor.set(p, at);
          }
          world.handed += out.length;
          if (out.length === 0) await new Promise((r) => setTimeout(r, Math.min(waitMs, 5)));
          return out;
        },
        commit: async (positions: Record<string, string>) => {
          for (const [p, at] of Object.entries(positions)) committed.set(p, Number(at) + 1);
        },
        lag: async () =>
          Object.fromEntries(partitions.map((items, p) => [`${p}`, items.length - (committed.get(`${p}`) ?? 0)])),
        close: async () => {},
      };
    },
  } as unknown as ProtocolAdapter;
  async function deliver(ops: Operation[]): Promise<(OperationResult | Error)[]> {
    batches.push(ops.length);
    const special = await world.receive?.(ops);
    const results = special ?? ops.map(() => ({ status: 'ok', headers: {} }));
    results.forEach((r, i) => {
      if (!(r instanceof Error))
        delivered.push({ payload: ops[i]!.payload, address: ops[i]!.address, headers: ops[i]!.headers });
    });
    return results;
  }
  return { world, adapter };
}

export const channel = Channel.parse({
  id: 'ch',
  systemId: 's',
  name: 'ch',
  protocol: 'memory',
  realConfig: {},
  virtualConfig: {},
});

export function stream(
  adapter: ProtocolAdapter,
  pipeline: Partial<Pipeline> & Pick<Pipeline, 'graph'>,
  extra: Partial<PipelineJob> & { startWorkflows?: (requests: unknown[]) => Promise<void> } = {},
) {
  const parsed = Pipeline.parse({ id: 'p', name: 'p', commitMs: 50, traceSample: 0, ...pipeline });
  const stats: StreamStats[] = [];
  const traces: TraceMessage[] = [];
  const errors: ErrorCount[] = [];
  const runtime = new PipelineRuntime(
    {
      runId: 'r',
      pipeline: parsed,
      endpoints: Object.fromEntries(
        parsed.graph.nodes
          .filter((n) => n.kind === 'source' || n.kind === 'sink')
          .map((n) => [
            n.id,
            {
              channel,
              side: 'peer',
              config: {},
              secrets: [],
              schemas: [],
              mappings: [],
              variables: {},
              dataDir: '/tmp',
            },
          ]),
      ),
      env: {},
      mappings: [],
      store: join(mkdtempSync(join(tmpdir(), 'fc-')), 'stream.db'),
      worker: 0,
      sinceTs: null,
      ...extra,
    },
    {
      stats: (s) => stats.push(s),
      trace: (m) => traces.push(...m),
      errors: (e) => errors.push(...e),
      startWorkflows: async (r) => extra.startWorkflows?.(r),
    },
    async () => adapter,
  );
  return { runtime, stats, traces, errors };
}
export async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('It did not happen in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}
