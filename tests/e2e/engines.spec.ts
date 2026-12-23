import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, installSample, launch, pick, test } from './app.ts';

const nav = (page: Page, to: string) => page.getByTestId(`nav-${to}`).click();
const figure = (page: Page, name: string) => page.getByTestId(`figure-${name}`);
/** The number behind a label, whatever its format. */
const amount = async (page: Page, name: string) =>
  Number((await figure(page, name).textContent())!.replace(/[^\d.]/g, ''));
const pidOf = (app: ElectronApplication, name: RegExp) =>
  app.evaluate(
    ({ app: electron }, source) =>
      electron.getAppMetrics().find((m) => m.type === 'Utility' && new RegExp(source, 'i').test(m.name ?? ''))?.pid ??
      null,
    name.source,
  );

test('a virtual line feeds a stream, which books results and starts workflows', async ({ desk: { page }, dataDir }) => {
  await installSample(page);
  await nav(page, 'pipeline');
  await page.getByRole('button', { name: '스트림 시작' }).click();
  await expect(page.getByTestId('stream-state')).toContainText('실행 중');
  await nav(page, 'lines');
  await expect(page.getByTestId('station')).toHaveCount(16);
  await page.getByRole('button', { name: '라인 가동' }).click();
  await expect(page.getByTestId('line-live')).toBeVisible();
  await expect(page.getByTestId('busy-lines')).toHaveText('1');
  await expect(page.getByTestId('line-live')).toBeHidden({ timeout: 45_000 });

  await nav(page, 'pipeline');
  await expect.poll(() => amount(page, 'delivered')).toBeGreaterThan(40);
  await expect(figure(page, 'dead')).toContainText('0');
  await page.getByRole('button', { name: '다 처리하고 중지' }).click();
  await expect(page.getByTestId('stream-state')).toBeHidden({ timeout: 15_000 });

  // Each engine left a record of its own kind, and one ID leads through all of them.
  await nav(page, 'runs');
  for (const kind of ['스트림', '가상 라인', '업무 흐름'])
    await expect(page.getByTestId('run-item').filter({ hasText: kind }).first()).toBeVisible();
  await page.getByTestId('run-item').filter({ hasText: '업무 흐름' }).first().click();
  await page.getByRole('tab', { name: '흐름 추적' }).click();
  // The button beside the list has the same name, so this waits until the flow is there.
  await expect(page.getByTestId('sequence')).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: '모든 실행에서 추적' }).last().click();
  const everywhere = page.getByTestId('everywhere');
  for (const kind of ['가상 라인 ·', '스트림 ·', '업무 흐름 ·'])
    await expect(everywhere.getByText(kind).first()).toBeVisible();
  await expect(everywhere.getByTestId('sequence')).toBeVisible();
  // The workflow wrote what it did into the only folder it can reach.
  expect(readdirSync(join(dataDir, 'files', 'holds')).length).toBeGreaterThan(0);
});

test('refused events wait in the dead letter queue until they are sent again or dropped', async ({
  desk: { page },
}) => {
  await installSample(page);
  await nav(page, 'pipeline');
  await page.getByTestId('node-sink').filter({ hasText: 'ERP 실적' }).click();
  const inspector = page.getByTestId('inspector');
  await inspector.getByLabel('경로', { exact: true }).fill('/nowhere');
  await inspector.getByLabel('재시도 횟수').fill('1');
  // Starting saves first.
  await page.getByRole('button', { name: '스트림 시작' }).click();
  await expect(page.getByTestId('stream-state')).toContainText('실행 중');
  await nav(page, 'lines');
  await page.getByRole('button', { name: '라인 가동' }).click();
  await nav(page, 'pipeline');
  await expect.poll(() => amount(page, 'dead'), { timeout: 30_000 }).toBeGreaterThan(1);
  await page.getByRole('button', { name: /^DLQ/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('details').first()).toContainText('501');
  await dialog.locator('summary').first().click();
  await expect(dialog.locator('details').first()).toContainText('DOOR-');
  await dialog.getByRole('button', { name: '모두 버리기' }).click();
  await page.getByRole('dialog').last().getByRole('button', { name: '모두 버리기' }).click();
  await page.keyboard.press('Escape');
  await nav(page, 'lines');
  await page.getByRole('button', { name: '정지' }).click();
  await nav(page, 'pipeline');
  await page.getByRole('button', { name: '중지', exact: true }).click();
  await expect(page.getByRole('button', { name: '스트림 시작' })).toBeVisible();
});

test('a stream drawn by hand runs, and a workflow follows its schedule', async ({ desk: { page } }) => {
  await installSample(page);
  await nav(page, 'pipeline');
  await page.getByRole('button', { name: '새 스트림' }).click();
  await expect(page.getByTestId('issues')).toContainText('확인할 것');
  await page.getByTestId('add-source').click();
  const inspector = page.getByTestId('inspector');
  await pick(page, '채널', /설비 신호/, inspector);
  await page.getByTestId('add-throttle').click();
  await page.getByTestId('add-sink').click();
  await pick(page, '채널', /ERP 실적 API/, inspector);
  await pick(page, '메서드', 'POST', inspector);
  await inspector.getByLabel('경로', { exact: true }).fill('/finished');
  await expect(page.getByTestId('issues')).toContainText('실행할 수 있습니다');
  await page.getByRole('button', { name: '스트림 시작' }).click();
  await expect(page.getByTestId('stream-state')).toContainText('실행 중');
  await expect(page.getByTestId('node-sink').getByTestId('queue')).toContainText('/ 1,000');

  await nav(page, 'workflow');
  const schedule = page.getByTestId('schedule');
  await expect(schedule).toContainText('다음 실행');
  await pick(page, '스케줄', '간격', schedule);
  await schedule.getByLabel('간격(ms)').fill('1000');
  await schedule.getByRole('switch').click();
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await nav(page, 'runs');
  await expect
    .poll(() => page.getByTestId('run-item').filter({ hasText: '일일 생산 보고' }).count(), { timeout: 15_000 })
    .toBeGreaterThan(1);
  await page.getByTestId('run-item').filter({ hasText: '일일 생산 보고' }).first().click();
  await expect(page.getByRole('main')).toContainText('스케줄');
});

test('a load test reports what arrived, with curves', async ({ desk: { page } }) => {
  await installSample(page);
  await nav(page, 'loads');
  for (const [i, value] of ['1', '3'].entries())
    await page.getByTestId('stage').nth(i).getByLabel('시간(초)').fill(value);
  await page.getByRole('button', { name: '시험 시작' }).click();
  await expect(page.getByTestId('load-live')).toBeVisible();
  const result = page.getByTestId('load-result');
  await expect(result).toContainText('3,500', { timeout: 20_000 });
  await expect(page.getByText('성공').first()).toBeVisible();
  await page.getByRole('button', { name: '결과 보기' }).click();
  await expect(page.getByTestId('figures')).toContainText('유실');
  await expect(page.getByTestId('curves').getByTestId('chart-perSecond')).toBeVisible();
  await nav(page, 'monitor');
  await expect(page.getByTestId('processes')).toContainText('스트림 엔진');
});

test('the stream engine dies and comes back by itself while the rest goes on', async ({ dataDir }) => {
  const { app, page } = await launch(dataDir);
  await installSample(page);
  await nav(page, 'pipeline');
  await page.getByRole('button', { name: '스트림 시작' }).click();
  await expect(page.getByTestId('stream-state')).toContainText('실행 중');
  const engine = await pidOf(app, /engine/);
  const before = await pidOf(app, /data|stream/);
  await app.evaluate((_, pid) => void process.kill(pid!, 'SIGKILL'), before);
  await expect.poll(() => pidOf(app, /data|stream/), { timeout: 15_000 }).not.toBe(before);
  await expect(page.getByTestId('stream-state')).toContainText('실행 중', { timeout: 15_000 });
  // It really works again: a line's signals arrive.
  await nav(page, 'lines');
  await page.getByRole('button', { name: '라인 가동' }).click();
  await nav(page, 'pipeline');
  await expect.poll(() => amount(page, 'delivered'), { timeout: 30_000 }).toBeGreaterThan(5);
  expect(await pidOf(app, /engine/)).toBe(engine);
  await app.close();
});

test('a plugin adds a protocol only after it was installed and switched on', async ({ desk: { app, page } }) => {
  await app.evaluate(
    ({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    },
    resolve(import.meta.dirname, '../../sdk/examples/modbus'),
  );
  await installSample(page);
  await nav(page, 'settings');
  await page.getByRole('button', { name: '폴더에서 설치' }).click();
  const plugin = page.getByTestId('plugin');
  await expect(plugin).toContainText('Modbus');
  await expect(plugin.getByRole('switch')).not.toBeChecked();
  await plugin.getByRole('switch').click();
  await expect(plugin.getByRole('switch')).toBeChecked();
  await nav(page, 'systems');
  await page.getByText('Line PLC', { exact: true }).first().click();
  await page.getByRole('main').getByRole('button', { name: '새 채널' }).last().click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /Modbus/ })
    .click();
  await page.getByRole('button', { name: '연결 확인' }).first().click();
  await expect(page.getByText(/연결됐습니다/)).toBeVisible();
});

test('streams go on without a window when that is switched on', async ({ dataDir }) => {
  const { app, page } = await launch(dataDir);
  await installSample(page);
  await nav(page, 'settings');
  await page.getByLabel('창을 닫아도 계속 실행').click();
  await nav(page, 'pipeline');
  await page.getByRole('button', { name: '스트림 시작' }).click();
  await expect(page.getByTestId('stream-state')).toContainText('실행 중');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await new Promise((r) => setTimeout(r, 1500));
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
  const again = app.waitForEvent('window');
  await app.evaluate(({ app: electron }) => void electron.emit('second-instance'));
  const page2 = await again;
  await expect(page2.getByTestId('stream-state')).toContainText('실행 중', { timeout: 15_000 });
  await app.close();
  expect(existsSync(dataDir)).toBe(true);
});
