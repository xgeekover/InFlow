import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import { installSample, run } from './app.ts';

/**
 * The packaged app ignores Node's debugging switches on purpose, so Playwright cannot attach to
 * it the usual way. It drives the window through Chromium's own debugging port instead.
 */
test('the packaged app opens its window and runs the sample', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-packaged-'));
  const port = 9333;
  const args = ['--lang=ko', `--data-dir=${dir}`, `--remote-debugging-port=${port}`];
  if (process.platform === 'linux') args.push('--no-sandbox');
  const child: ChildProcess = spawn(process.env.FC_EXECUTABLE!, args, { stdio: 'ignore' });
  try {
    await expect(async () => {
      const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { url: string }[];
      expect(list.some((t) => t.url.startsWith('app://'))).toBe(true);
    }).toPass({ timeout: 30_000 });
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const page = browser.contexts()[0]!.pages()[0]!;
    const problems: string[] = [];
    page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    page.on('pageerror', (e) => problems.push(e.message));
    await installSample(page);
    await run(page, '성공');
    await page.getByRole('button', { name: '결과 보기' }).click();
    await page.getByRole('tab', { name: '흐름 추적' }).click();
    await expect(page.getByTestId('sequence').getByText('Robot Cell', { exact: true })).toBeVisible();
    await page.screenshot({ path: join(test.info().outputDir, 'packaged.png') });
    expect(problems).toEqual([]);
    await browser.close();
  } finally {
    const gone = new Promise((r) => child.once('exit', r));
    child.kill();
    await gone;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
