import type { FlowNode } from '../../src/shared/model.ts';
import { expect, installSample, test } from './app.ts';

/** Communication and long runs must never slow the window down: they live in other processes. */
test('the window stays quick while thousands of messages go through', async ({ desk: { page } }) => {
  await installSample(page);
  const scenarioId = await page.evaluate(async () => {
    const list = await window.workbench.invoke('entity.list', { kind: 'scenarios' });
    if (!list.ok) throw new Error(list.error.message);
    const base = list.data.find((s) => s.id === 'smp-sc-flow')!;
    const node = (id: string, kind: string, y: number, data: object) =>
      ({ id, kind, label: id, x: 0, y, data }) as unknown as FlowNode;
    const value = {
      ...base,
      id: 'load',
      name: '0. load',
      graph: {
        nodes: [
          node('s', 'start', 0, {}),
          node('loop', 'loop', 150, { kind: 'count', count: 20_000, concurrency: 50 }),
          node('send', 'action', 300, {
            channelId: 'smp-mes-api',
            operation: 'request',
            address: '/work-orders',
            params: { method: 'POST' },
            payload: '{"orderNo":"WO-{{loop.index}}","item":"A","qty":1}',
            assertions: [{ left: 'last.status', op: 'eq', right: '201', name: '' }],
          }),
          node('e', 'end', 450, {}),
        ],
        edges: [
          ['s', 'loop', 'out'],
          ['loop', 'send', 'body'],
          ['send', 'loop', 'out'],
          ['loop', 'e', 'done'],
        ].map(([source, target, handle]) => ({ id: `${source}-${handle}`, source, target, handle })),
      },
    };
    const saved = await window.workbench.invoke('entity.save', { kind: 'scenarios', value });
    if (!saved.ok) throw new Error(JSON.stringify(saved.error));
    return 'load';
  });
  await page.reload();
  await page.getByLabel('시나리오', { exact: true }).click();
  await page.getByRole('option', { name: '0. load' }).click();
  expect(scenarioId).toBe('load');

  // Every gap between two drawn frames, while the run goes on and the user clicks around.
  await page.evaluate(() => {
    const w = window as unknown as { gaps: number[] };
    w.gaps = [];
    let last = performance.now();
    const tick = (now: number) => {
      w.gaps.push(now - last);
      last = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.getByRole('button', { name: '실행', exact: true }).click();
  await expect(page.getByTestId('run-state')).toContainText('실행 중');
  const clicks: number[] = [];
  for (let i = 0; i < 12 && (await page.getByTestId('run-state').textContent())?.includes('실행 중'); i++) {
    const t0 = Date.now();
    await page.getByTestId(i % 2 ? 'node-loop' : 'node-action').click();
    await expect(page.getByTestId('inspector').locator('h3').first()).toHaveText(i % 2 ? '반복' : '보내기·조회');
    clicks.push(Date.now() - t0);
  }
  await expect(page.getByTestId('run-state')).toContainText('성공', { timeout: 45_000 });
  const gaps = (await page.evaluate(() => (window as unknown as { gaps: number[] }).gaps)).sort((a, b) => a - b);
  const p99 = gaps[Math.floor(gaps.length * 0.99)]!;
  const state = await page.getByTestId('run-state').textContent();
  console.log(
    `${state} | frames ${gaps.length}, p99 gap ${p99.toFixed(0)} ms, longest ${gaps.at(-1)!.toFixed(0)} ms | clicks max ${Math.max(...clicks)} ms`,
  );
  expect(clicks.length).toBeGreaterThan(3);
  expect(p99).toBeLessThan(100);
  expect(gaps.at(-1)).toBeLessThan(500);
});
