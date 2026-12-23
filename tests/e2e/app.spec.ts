import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, installSample, launch, pick, run, test } from './app.ts';

test('the sample factory runs from first start to trace and reports', async ({ desk: { app, page }, dataDir }) => {
  await installSample(page);
  await expect(page.getByText('Simulation', { exact: true })).toBeVisible();
  await run(page, '성공');
  await expect(page.locator('[data-testid=node-action][data-state=ok]').first()).toBeVisible();

  await page.getByRole('button', { name: '결과 보기' }).click();
  await page.getByRole('tab', { name: '단계' }).click();
  await page
    .getByTestId('steps')
    .getByRole('button', { name: /작업지시 전송/ })
    .click();
  await expect(page.getByTestId('steps')).toContainText('orderNo');
  await page.getByRole('tab', { name: '흐름 추적' }).click();
  const sequence = page.getByTestId('sequence');
  for (const lane of ['InLoop', 'MES', 'Robot Cell', 'Line PLC', 'ERP'])
    await expect(sequence.getByText(lane, { exact: true })).toBeVisible();
  await sequence.getByRole('button', { name: /work-orders/ }).click();
  await expect(page.getByTestId('message-detail')).toContainText('DOOR-FR');

  for (const [button, format] of [
    ['HTML 보고서', 'html'],
    ['Excel 보고서', 'xlsx'],
  ] as const) {
    const file = join(dataDir, `report.${format}`);
    await app.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
    }, file);
    await page.getByRole('button', { name: button }).click();
    await expect(page.getByText(file)).toBeVisible({ timeout: 20_000 });
    const bytes = readFileSync(file);
    expect(bytes.length).toBeGreaterThan(2000);
    if (format === 'html') expect(bytes.toString()).toContain('작업지시 전송');
    else expect(bytes.subarray(0, 2).toString()).toBe('PK');
  }
});

test('faults, disconnection and a mapping scenario recover as designed', async ({ desk: { page } }) => {
  await installSample(page);
  await page.getByLabel('시나리오', { exact: true }).click();
  await page.getByRole('option').nth(1).click();
  await run(page, '성공', 60_000);
  await page.getByRole('button', { name: '결과 보기' }).click();
  await page.getByRole('tab', { name: '메시지' }).click();
  await page.getByLabel('오류·장애만').click();
  await expect(page.getByTestId('messages').getByRole('button').first()).toBeVisible();
});

test('a scenario built by hand: systems, virtual server, designer, branch, loop, save and reopen', async ({
  dataDir,
}) => {
  const first = await launch(dataDir);
  let page = first.page;
  await page.getByRole('button', { name: '새 시나리오' }).click();
  await expect(page.getByTestId('node-end')).toBeVisible();
  await expect(page.getByTestId('add-action')).toBeDisabled();

  // A system with one virtual REST channel and a rule.
  await page.getByTestId('nav-systems').click();
  await page.getByRole('button', { name: '새 시스템' }).click();
  await page.getByLabel('이름', { exact: true }).fill('창고');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByRole('main').getByRole('button', { name: '새 채널' }).last().click();
  await page.getByRole('dialog').getByRole('button', { name: 'REST API' }).click();
  await page.getByLabel('포트 *').fill('18099');
  await page.getByRole('tab', { name: '가상 시스템의 동작' }).click();
  await page.getByRole('button', { name: '규칙 추가' }).click();
  await page.getByLabel('상태 코드').fill('200');
  await page.getByLabel('내용', { exact: true }).fill('{"stock": {{request.payload.qty}}}');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByRole('tab', { name: '접속과 형식' }).click();
  await page.getByRole('button', { name: '연결 확인' }).click();
  await expect(page.getByText(/연결됐습니다/)).toBeVisible();

  // start → loop(3) → request → check, and back; loop done → end
  await page.getByTestId('nav-designer').click();
  const inspector = page.getByTestId('inspector');
  await page.getByTestId('node-start').click();
  await page.getByTestId('add-loop').click();
  await inspector.getByLabel('개수').fill('3');
  await page.getByTestId('node-loop').click();
  await page.getByTestId('add-action').click();
  await pick(page, '메서드', 'POST', inspector);
  await inspector.getByLabel('경로').fill('/stock');
  await inspector.getByLabel('내용', { exact: true }).fill('{"qty": {{loop.index}}}');
  await inspector.getByRole('button', { name: '확인 추가' }).click();
  await inspector.getByLabel('값의 위치').fill('payload.stock');
  await inspector.getByLabel('기댓값').fill('{{loop.index}}');
  // The body has to lead back to the loop, and the designer says so until it does.
  await expect(page.getByTestId('issues')).toContainText('확인할 것');
  await expect(page.getByRole('button', { name: '실행', exact: true })).toBeDisabled();
  const from = page.getByTestId('node-action').locator('.source[data-handleid=out]');
  const to = page.getByTestId('node-loop').locator('.target');
  await from.hover();
  await page.mouse.down();
  const box = (await to.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y - 30, { steps: 8 });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByTestId('issues')).toContainText('실행할 수 있습니다');

  // Undo and redo cover the drawing too.
  await page.getByRole('button', { name: '되돌리기' }).click();
  await expect(page.getByTestId('issues')).toContainText('확인할 것');
  await page.getByRole('button', { name: '다시 하기' }).click();
  await run(page, '성공');
  await expect(page.getByTestId('node-action')).toContainText('3');

  // A failing check is reported on the node and in the result.
  await page.getByTestId('node-action').click();
  await inspector.getByLabel('기댓값').fill('99');
  await run(page, '실패');
  await expect(page.locator('[data-testid=node-action][data-state=bad]')).toBeVisible();
  await page.getByRole('button', { name: '결과 보기' }).click();
  await expect(page.getByTestId('first-error')).toBeVisible();
  await first.app.close();
  expect(first.problems).toEqual([]);

  // Everything is still there after a restart.
  const second = await launch(dataDir);
  page = second.page;
  await page.getByTestId('nav-designer').click();
  await expect(page.getByTestId('node-action')).toContainText('/stock');
  await page.getByTestId('nav-runs').click();
  await expect(page.getByTestId('run-item')).toHaveCount(2);
  await second.app.close();
});

test('unsaved work, language and environment modes', async ({ desk: { page } }) => {
  await installSample(page);
  await page.getByTestId('add-delay').click();
  await expect(page.getByText('저장 안 됨')).toBeVisible();
  await page.getByTestId('nav-environments').click();
  await page.getByRole('dialog').getByRole('button', { name: '취소' }).click();
  await page.keyboard.press('Control+s');
  await expect(page.getByText('저장 안 됨')).toBeHidden();

  await page.getByTestId('nav-environments').click();
  await page.getByRole('button', { name: /전부 가상/ }).click();
  await page.getByRole('radio', { name: /Hybrid/ }).click();
  await page.getByRole('radiogroup', { name: 'Result DB' }).getByRole('radio', { name: '실제' }).click();
  await expect(page.getByRole('radiogroup', { name: 'Result DB' }).getByRole('radio', { name: '실제' })).toBeChecked();
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.getByText('저장했습니다').first()).toBeVisible();

  await page.getByTestId('nav-settings').click();
  await pick(page, '언어', 'English');
  await expect(page.getByTestId('nav-designer')).toHaveText('E2E scenarios');
});

test('a typed password is part of what is saved, and closing asks about unsaved work', async ({ dataDir }) => {
  const { app, page } = await launch(dataDir);
  await installSample(page);
  await page.getByTestId('nav-systems').click();
  await page.getByText('Result DB', { exact: true }).first().click();
  await page
    .getByRole('button', { name: /PostgreSQL/i })
    .first()
    .click();
  // The only change is the password, and the next click after typing is Test.
  await page
    .getByLabel(/^비밀번호/)
    .first()
    .fill('typed-1');
  await page.getByRole('button', { name: '연결 확인' }).first().click();
  await expect(page.getByLabel(/^비밀번호/).first()).toHaveAttribute('placeholder', /저장/);
  await page.getByLabel(/^이름/).first().fill('  DB channel  ');
  await page
    .getByLabel(/^비밀번호/)
    .first()
    .fill('typed-2');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page.getByText('저장했습니다').first()).toBeVisible();
  await expect(page.getByText('저장 안 됨')).toBeHidden();

  // 0 keeps the window, 1 closes it.
  await app.evaluate(({ dialog }) => {
    const answers = [0, 1];
    dialog.showMessageBoxSync = () => answers.shift() ?? 1;
  });
  await page.getByLabel(/^이름/).first().fill('changed');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await page.waitForTimeout(500);
  await expect(page.getByLabel(/^이름/).first()).toHaveValue('changed');
  const closed = page.waitForEvent('close');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await closed;
  await app.close().catch(() => {});
});

test('the app recovers when the engine process dies in the middle of a run', async ({ dataDir }) => {
  const { app, page } = await launch(dataDir);
  await installSample(page);
  await page.getByRole('button', { name: '실행', exact: true }).click();
  await expect(page.getByTestId('run-state')).toContainText('실행 중');
  await app.evaluate(({ app: electron }) => {
    const engine = electron.getAppMetrics().find((m) => m.type === 'Utility' && /engine/i.test(m.name ?? ''));
    process.kill(engine!.pid, 'SIGKILL');
  });
  await expect(page.getByTestId('run-state')).toContainText('중단');
  await expect(page.getByRole('alert')).toBeHidden({ timeout: 15_000 });
  await run(page, '성공');
  await page.getByTestId('nav-runs').click();
  await expect(page.getByTestId('run-item')).toHaveCount(2);
  await expect(page.getByTestId('run-item').last()).toContainText('중단');
  await app.close();
});

test('the window has no way out of the sandbox', async ({ dataDir }) => {
  const { app, page } = await launch(dataDir);
  const seen = await page.evaluate(async () => {
    const tries = {
      node: typeof (globalThis as { require?: unknown }).require + typeof (globalThis as { process?: unknown }).process,
      api: Object.keys(window.inloop).sort().join(),
      network: await fetch('http://127.0.0.1:1').then(
        () => 'open',
        () => 'blocked',
      ),
      evaluated: '',
      unknown: await window.inloop.invoke('exportReport' as never, null as never),
      bad: await window.inloop.invoke('run.start', { scenarioId: 1 } as never),
    };
    try {
      tries.evaluated = String(new Function('return 1')());
    } catch {
      tries.evaluated = 'blocked';
    }
    return tries;
  });
  expect(seen.node).toBe('undefinedundefined');
  expect(seen.api).toBe('invoke,on');
  expect(seen.evaluated).toBe('blocked');
  expect(seen.unknown).toMatchObject({ ok: false, error: { code: 'unknownRequest' } });
  expect(seen.bad).toMatchObject({ ok: false, error: { code: 'invalidInput' } });
  const preferences = await app.evaluate(({ BrowserWindow }) =>
    (
      BrowserWindow.getAllWindows()[0]!.webContents as unknown as { getLastWebPreferences(): object }
    ).getLastWebPreferences(),
  );
  expect(preferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false });
  expect(seen.network).toBe('blocked');
  await page.evaluate(() => window.open('https://example.com'));
  await page.evaluate(() => {
    location.href = 'https://example.com';
  });
  await page.waitForTimeout(300);
  expect(app.windows()).toHaveLength(1);
  expect(page.url()).toMatch(/^app:\/\/flowcraft/);
  await app.close();
});

test('dark is the first theme, and light, dark or the system can be chosen for good', async ({ dataDir }) => {
  const html = (page: Page) => page.locator('html');
  const asked = (app: ElectronApplication) => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource);
  let { app, page } = await launch(dataDir);
  await page.getByTestId('nav-settings').click();
  await expect(page.getByLabel('테마', { exact: true })).toHaveText('다크');
  await expect(html(page)).toHaveClass(/dark/);
  expect(await asked(app)).toBe('dark');

  await pick(page, '테마', '라이트');
  await expect(html(page)).not.toHaveClass(/dark/);
  await expect.poll(() => asked(app)).toBe('light');
  await app.close();

  ({ app, page } = await launch(dataDir));
  await expect.poll(() => asked(app)).toBe('light');
  await expect(html(page)).not.toHaveClass(/dark/);
  await page.getByTestId('nav-settings').click();
  await pick(page, '테마', '시스템');
  await expect.poll(() => asked(app)).toBe('system');
  const system = await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors);
  await expect(html(page)).toHaveClass(system ? /dark/ : /^(?!.*dark)/);
  await app.close();
});

for (const [name, database] of [
  ['InFlow', 'inflow.db'],
  ['FlowCraft', 'flowcraft.db'],
] as const)
  test(`the data from when the app was called ${name} stays in use`, async ({ dataDir }) => {
    test.skip(process.platform !== 'linux', 'Only there can a test choose where the folders of apps are');
    const former = join(dataDir, name);
    const first = await launch(former);
    await installSample(first.page);
    await first.app.close();
    for (const end of ['', '-wal', '-shm'])
      if (existsSync(join(former, `inloop.db${end}`)))
        renameSync(join(former, `inloop.db${end}`), join(former, `${database}${end}`));

    const { app, page } = await launch(null, { XDG_CONFIG_HOME: dataDir });
    await page.getByTestId('nav-designer').click();
    await expect(page.getByTestId('node-start')).toBeVisible();
    expect(await app.evaluate(({ app: electron }) => electron.getPath('userData'))).toBe(former);
    await app.close();
    expect(existsSync(join(former, 'inloop.db'))).toBe(false);
    expect(existsSync(join(dataDir, 'InLoop', 'inloop.db'))).toBe(false);
  });

test('the first language is that of the PC, and a later start never changes it', async ({ dataDir }) => {
  const title = (page: Page) => page.getByRole('button', { name: /^(샘플 공장 불러오기|Load the sample factory)$/ });
  const first = await launch(dataDir, {}, 'en-US');
  await expect(title(first.page)).toHaveText('Load the sample factory');
  await first.app.close();
  const second = await launch(dataDir, {}, 'ko');
  await expect(title(second.page)).toHaveText('Load the sample factory');
  await second.app.close();
  // Data of an earlier version, where nobody had touched the settings: that app was in Korean.
  const db = new DatabaseSync(join(dataDir, 'inloop.db'));
  db.exec('DELETE FROM settings');
  db.close();
  const third = await launch(dataDir, {}, 'en-US');
  await expect(title(third.page)).toHaveText('샘플 공장 불러오기');
  await third.app.close();
});
