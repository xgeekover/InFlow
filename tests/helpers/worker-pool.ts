import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MANIFESTS, peerConfig } from '../../src/adapters/registry.ts';
import type { ExecuteRequest } from '../../src/engine/types.ts';
import { EndpointPool } from '../../src/host/endpoint-pool.ts';
import { WorkerEndpoint } from '../../src/host/worker-endpoint.ts';
import { Channel, type ConfigRecord, type Definitions, type Side, type TraceMessage } from '../../src/shared/model.ts';

export const PW = 'wb_test_Pw1';
export const HOST = process.env.WB_HOST ?? '127.0.0.1';
const EMPTY: Definitions = { systems: [], channels: [], schemas: [], interfaces: [], mappings: [] };

/** Real Workers and real drivers, without the rest of the app. */
export function workerPool() {
  const traces: TraceMessage[] = [];
  const states: string[] = [];
  const pool = new EndpointPool({
    manifest: (p) => MANIFESTS.find((m) => m.protocol === p)!,
    peerConfig,
    resolveSecrets: async (ids) => Object.fromEntries(ids.map((id) => [id, id === 'pw' ? PW : 'wrong-password'])),
    create: (spec, events) => new WorkerEndpoint(spec, events),
    onTrace: (m) => traces.push(...m),
    onState: (_, side, state) => states.push(`${side}:${state}`),
    dataDir: mkdtempSync(join(tmpdir(), 'wb-')),
  });
  return {
    pool,
    traces,
    states,
    open: async (
      channel: Partial<Channel> & { protocol: string },
      side: Side = 'peer',
      binding: 'real' | 'virtual' = 'real',
      defs: Partial<Definitions> = {},
    ) => {
      const { handle } = await pool.acquire({
        channel: Channel.parse({ id: 'ch', systemId: 's', name: 'ch', ...channel }),
        binding,
        side,
        defs: { ...EMPTY, ...defs },
        variables: {},
        scope: 'test',
      });
      return handle;
    },
    received: async (n: number, side: Side, direction: 'in' | 'out' = 'in') => {
      const find = () => traces.filter((t) => t.side === side && t.direction === direction && t.phase === 'message');
      for (let i = 0; i < 200 && find().length < n; i++) await new Promise((r) => setTimeout(r, 50));
      return find();
    },
  };
}
export const request = (
  operation: string,
  r: Partial<ExecuteRequest> & { params?: ConfigRecord } = {},
): ExecuteRequest => ({
  operation,
  address: '',
  params: {},
  headers: {},
  payload: undefined,
  correlationId: 'corr-1',
  timeoutMs: 10_000,
  ...r,
});
export const within = (ms = 10_000) => AbortSignal.timeout(ms);
/**
 * One port per call, from a hundred that belong to this test process. All of them are below those
 * that the system hands out by itself (from 32768 on Linux), which another connection may hold.
 */
let port = 10_000 + (process.pid % 220) * 100;
export const freePort = () => ++port;
