import { expect, installSample, test } from './app.ts';
import { startFailing } from './failing.ts';

test('errors of everything that runs at the same time, down to the step that failed', async ({ desk: { page } }) => {
  await installSample(page);
  const { receipts, packing, issue, load, stock, send } = await startFailing(page, 'ko', 12);
  await expect(page.getByTestId('recent-errors')).toBeVisible();
  await page.getByTestId('nav-monitor').click();
  // The curves come first, as before, and the tab says how many errors there are.
  await expect(page.getByTestId('chart-cpu')).toBeVisible();
  await page.getByRole('tab', { name: /^에러 ?\d/ }).click();

  const row = (name: string) => page.getByTestId('error-subjects').getByRole('row').filter({ hasText: name });
  for (const name of [receipts, issue, load]) {
    await expect(row(name)).toContainText('실행 중');
    await expect(row(name).getByRole('cell').nth(4)).not.toHaveText('0');
  }
  await expect(row(receipts)).toContainText('got 503');
  await expect(row(issue)).toContainText('got 409');
  await expect(row(stock)).toContainText('끝남');
  await expect(row(stock).getByRole('cell').nth(3)).toHaveText('2');
  // One that is fine stands in the same table, with nothing against it.
  await expect(row(packing)).toContainText('실행 중');
  await expect(row(packing).getByRole('cell').nth(4)).toHaveText('0');

  const groups = page.getByTestId('error-groups').getByRole('listitem');
  await expect(groups).toHaveCount(4);
  await row(issue).getByRole('button').click();
  await expect(groups).toHaveCount(1);
  await expect(groups).toContainText(send);
  await row(packing).getByRole('button').click();
  await expect(page.getByTestId('no-errors')).toBeVisible();
  await page.getByRole('button', { name: '모두 보기' }).click();
  await groups.filter({ hasText: receipts }).getByRole('button', { name: '열기' }).click();
  // Straight to what failed, also while it is still running.
  await expect(page.getByRole('main')).toContainText(receipts);
  await expect(page.getByRole('switch')).toBeChecked();
  await expect(page.getByTestId('steps')).toContainText('got 503');
  await expect(page.getByTestId('steps')).not.toContainText('1000 ms');
  // The next run that is looked at opens as usual, and the way back leads to the errors.
  await page.getByTestId('run-item').filter({ hasText: packing }).click();
  await expect(page.getByTestId('steps')).toBeHidden();
  await page.getByTestId('nav-monitor').click();
  await expect(page.getByTestId('error-bars')).toBeVisible();
});
