import { appendFileSync, cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Channel } from '../../src/shared/model.ts';
import { startControlPlane } from '../helpers/control-plane.ts';
import { chain } from '../helpers/graph.ts';
import { freePort } from '../helpers/worker-pool.ts';

let w: Awaited<ReturnType<typeof startControlPlane>>;
afterEach(async () => {
  await w?.stop();
});
const SOURCE = resolve(import.meta.dirname, '../../sdk/examples/modbus');
const eq = (left: string, right: string) => ({ left, op: 'eq', right });

describe('plugins', () => {
  it('adds a protocol with a simulator, a client and a scenario, without a change to the engine', async () => {
    w = await startControlPlane();
    const info = await w.plane.plugins.install(SOURCE);
    expect(info).toMatchObject({ protocol: 'x-modbus', enabled: false, problem: '' });
    // Installed is not the same as switched on.
    expect((await w.invoke('catalog.manifests', null)).some((m) => m.protocol === 'x-modbus')).toBe(false);
    await w.invoke('plugin.enable', { name: 'modbus', on: true });
    expect((await w.invoke('catalog.manifests', null)).some((m) => m.protocol === 'x-modbus')).toBe(true);

    await w.save('systems', { id: 'plc', name: 'PLC', role: 'PLC' });
    await w.save('channels', {
      id: 'plc',
      systemId: 'plc',
      name: 'PLC',
      protocol: 'x-modbus',
      virtualConfig: { port: freePort() },
    } as Partial<Channel>);
    await w.save('environments', { id: 'sim', name: 'Sim', mode: 'simulation' });
    const act = (operation: string, address: string, extra = {}) =>
      ['action', { channelId: 'plc', operation, address, ...extra }] as const;
    await w.save('scenarios', {
      id: 'sc',
      name: 'Modbus',
      graph: chain({
        many: [...act('write', '100', { payload: '[7, 8, 9]' })],
        one: [...act('write', '103', { payload: '10' })],
        plc: [...act('set', '104', { actor: 'system', payload: '11' })],
        read: [
          ...act('read', '100', {
            params: { count: 5 },
            assertions: [eq('payload.values.0', '7'), eq('payload.values.3', '10'), eq('payload.values.4', '11')],
          }),
        ],
      }),
    });
    const r = await w.execute('sc', 'sim');
    expect(r).toMatchObject({ status: 'passed', error: '' });
    expect((await w.invoke('trace.query', { runId: r.runId })).total).toBeGreaterThan(6);

    // It is there again after a restart, and gone when it is removed.
    const { dir } = w;
    await w.stop();
    w = await startControlPlane(dir);
    expect((await w.execute('sc', 'sim')).status).toBe('passed');
    expect(await w.invoke('plugin.remove', { name: 'modbus' })).toEqual([]);
    await expect(w.execute('sc', 'sim')).rejects.toThrow();
  });

  it('refuses code that was changed after it was installed', async () => {
    w = await startControlPlane();
    await w.plane.plugins.install(SOURCE);
    await w.invoke('plugin.enable', { name: 'modbus', on: true });
    const { dir } = w;
    appendFileSync(join(dir, 'plugins', 'modbus', 'index.mjs'), '\n// changed');
    await w.stop();
    w = await startControlPlane(dir);
    const [p] = await w.invoke('plugin.list', null);
    expect(p).toMatchObject({ enabled: false });
    expect(p!.problem).toMatch(/changed/);
    await expect(w.invoke('plugin.enable', { name: 'modbus', on: true })).rejects.toThrow(/changed/);
  });

  it('refuses what is not a plugin', async () => {
    w = await startControlPlane();
    const folder = mkdtempSync(join(tmpdir(), 'plug-'));
    await expect(w.plane.plugins.install(folder)).rejects.toThrow(/no plugin.json/);
    cpSync(SOURCE, folder, { recursive: true });
    writeFileSync(
      join(folder, 'plugin.json'),
      JSON.stringify({ name: '../evil', version: '1', label: 'x', adapter: { operations: [] } }),
    );
    await expect(w.plane.plugins.install(folder)).rejects.toThrow(/name/);
    await expect(w.invoke('plugin.remove', { name: '../evil' })).rejects.toThrow(/does not exist/);
  });
});
