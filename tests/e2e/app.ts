import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test as base, type ElectronApplication, _electron as electron, expect, type Page } from '@playwright/test';
import type { RequestInput, RequestName, Responses } from '../../src/shared/ipc.ts';

const root = resolve(import.meta.dirname, '../..');

export async function launch(
  dataDir: string | null,
  env: Record<string, string> = {},
  /** The language of the PC, which decides the language of a first start. */
  language = 'ko',
): Promise<{ app: ElectronApplication; page: Page; problems: string[] }> {
  const args = [`--lang=${language}`, root, ...(dataDir ? [`--data-dir=${dataDir}`] : [])];
  // Containers and CI have no user namespaces for Chromium's sandbox.
  if (process.platform === 'linux') args.unshift('--no-sandbox');
  const app = await electron.launch({
    executablePath: createRequire(import.meta.url)('electron') as unknown as string,
    args,
    env: { ...(process.env as Record<string, string>), ...env },
    // Playwright would pretend that the system is light, whatever the app asks for.
    colorScheme: null,
  });
  const page = await app.firstWindow();
  const problems: string[] = [];
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  page.on('pageerror', (e) => problems.push(e.message));
  return { app, page, problems };
}

/** A fresh app per test. Any error in the console fails the test. */
export const test = base.extend<{ dataDir: string; desk: { app: ElectronApplication; page: Page } }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured argument
  dataDir: async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-e2e-'));
    await use(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  },
  desk: async ({ dataDir }, use) => {
    const { app, page, problems } = await launch(dataDir);
    await use({ app, page });
    await app.close();
    expect(problems).toEqual([]);
  },
});
export { expect };

export async function pick(page: Page, label: string | RegExp, option: string | RegExp, within = page.locator('body')) {
  await within.getByLabel(label, { exact: true }).click();
  await page.getByRole('option', { name: option }).click();
}
export async function installSample(page: Page) {
  await page.getByRole('button', { name: '샘플 공장 불러오기' }).click();
  await expect(page.getByTestId('node-start')).toBeVisible();
}
export async function run(page: Page, status: '성공' | '실패', timeout = 30_000) {
  await page.getByRole('button', { name: '실행', exact: true }).click();
  await expect(page.getByTestId('run-state')).toContainText(status, { timeout });
}
/** What the page itself asks the engine for, without the way through its forms. */
export const ask = async <K extends RequestName>(
  page: Page,
  name: K,
  input: RequestInput<K>,
): Promise<Responses[K]> => {
  const r = await page.evaluate(
    ([n, i]) =>
      (window as unknown as { inloop: { invoke(n: unknown, i: unknown): Promise<unknown> } }).inloop.invoke(n, i),
    [name, input] as const,
  );
  const { ok, data, error } = r as { ok: boolean; data: Responses[K]; error?: { message: string } };
  if (!ok) throw new Error(error!.message);
  return data;
};
