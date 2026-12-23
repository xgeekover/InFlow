import dns from 'node:dns';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type { EndpointContext } from '../../src/core/port.ts';
import { freePort } from '../helpers/worker-pool.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'opcua-name-'));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

it('OPC UA works where the network never says the full name of this PC, as on a Mac without a network', async () => {
  vi.spyOn(dns, 'lookupService').mockImplementation((() => {}) as never);
  const { opcuaAdapter } = await import('../../src/adapters/opcua/adapter.ts');
  const ctx = { dataDir, receive: async () => {}, lost: () => {} } as unknown as EndpointContext;
  const port = freePort();
  const system = opcuaAdapter.createSimulator!({ host: '127.0.0.1', port, nodes: 'ns=1;s=Line.Speed|Double|1.5' }, ctx);
  await system.open();
  const client = opcuaAdapter.createClient({ url: `opc.tcp://127.0.0.1:${port}/UA/InFlow` }, ctx);
  await client.open();
  const read = await client.execute(
    { operation: 'read', address: 'ns=1;s=Line.Speed', params: {}, headers: {}, payload: null },
    AbortSignal.timeout(5000),
  );
  expect(JSON.stringify(read)).toContain('1.5');
  await client.close();
  await system.close();
}, 20_000);
