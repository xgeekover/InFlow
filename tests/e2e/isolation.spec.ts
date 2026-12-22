import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { RequestInput, RequestName, Responses } from '../../src/shared/ipc.ts';
import { Workflow } from '../../src/shared/model.ts';
import { chain } from '../helpers/graph.ts';
import { expect, test } from './app.ts';

const ask = async <K extends RequestName>(page: Page, name: K, input: RequestInput<K>): Promise<Responses[K]> => {
  const r = await page.evaluate(
    ([n, i]) =>
      (window as unknown as { flowcraft: { invoke(n: unknown, i: unknown): Promise<unknown> } }).flowcraft.invoke(n, i),
    [name, input] as const,
  );
  const { ok, data, error } = r as { ok: boolean; data: Responses[K]; error?: { message: string } };
  if (!ok) throw new Error(error!.message);
  return data;
};

/**
 * V8 does not always manage to end only the Worker that asks for too much memory: a large block at
 * the limit ends the whole process. That may cost time, but nobody else's run and not the engine.
 */
test('a workflow that fills the memory fails alone', async ({ desk: { page }, dataDir }) => {
  test.setTimeout(170_000);
  const save = (w: Workflow) => ask(page, 'entity.save', { kind: 'workflows', value: { ...w } });
  mkdirSync(join(dataDir, 'files'), { recursive: true });
  writeFileSync(join(dataDir, 'files/big.json'), `[${Array(5_000_000).fill('{}').join()}]`);
  const { limits } = await ask(page, 'settings.get', null);
  await ask(page, 'settings.set', { limits: { ...limits, workflowWorkers: 1, workflowMemoryMb: 128 } });
  await save(
    Workflow.parse({
      id: 'hog',
      name: 'hog',
      graph: chain({ r: ['file', { operation: 'read', format: 'json', path: 'big.json' }] }),
    }),
  );
  await save(Workflow.parse({ id: 'calm', name: 'calm', graph: chain({ d: ['delay', { ms: 3000 }] }) }));
  const calm = await Promise.all([1, 2, 3].map(() => ask(page, 'workflow.start', { workflowId: 'calm', input: {} })));
  const hog = await ask(page, 'workflow.start', { workflowId: 'hog', input: {} });
  const status = async (runId: string) => (await ask(page, 'run.get', { runId })).run.status;
  await expect.poll(() => status(hog.runId), { timeout: 150_000, intervals: [500] }).toBe('failed');
  for (const { runId } of calm)
    await expect.poll(() => status(runId), { timeout: 30_000, intervals: [200] }).toBe('passed');
  // The engine has been there all the time.
  expect((await ask(page, 'monitor.now', null)).workflows).toMatchObject({ failed: 1, passed: 3 });
});
