import async_hooks from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { loadAdapter } from '../../src/adapters/registry.ts';
import type { EndpointContext } from '../../src/core/port.ts';
import { freePort } from '../helpers/worker-pool.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'opcua-name-'));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

it('OPC UA never asks the network for the name of this PC, which takes half a minute on a Mac without one', async () => {
  // Counted below everything that a library may have imported in its own way.
  const asked: string[] = [];
  const hook = async_hooks.createHook({
    init: (_, type) => void (/^GET(ADDR|NAME)INFOREQWRAP$/.test(type) && asked.push(type)),
  });
  hook.enable();
  const adapter = await loadAdapter('opcua');
  const ctx = { dataDir, receive: async () => {}, lost: () => {} } as unknown as EndpointContext;
  const port = freePort();
  const system = adapter.createSimulator!({ host: '127.0.0.1', port, nodes: 'ns=1;s=Line.Speed|Double|1.5' }, ctx);
  await system.open();
  const client = adapter.createClient({ url: `opc.tcp://127.0.0.1:${port}/UA/InLoop` }, ctx);
  await client.open();
  const read = await client.execute(
    { operation: 'read', address: 'ns=1;s=Line.Speed', params: {}, headers: {}, payload: null },
    AbortSignal.timeout(5000),
  );
  expect(JSON.stringify(read)).toContain('1.5');
  await client.close();
  await system.close();
  hook.disable();
  expect(asked).toEqual([]);
}, 20_000);
