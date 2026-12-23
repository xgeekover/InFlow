import { mkdirSync } from 'node:fs';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import en from '../../src/renderer/i18n/en.ts';
import ko, { type Locale } from '../../src/renderer/i18n/ko.ts';
import { expect, launch, test } from './app.ts';
import { startFailing } from './failing.ts';

/** The smallest window (800x560 with its frame), a laptop, the first size, Full HD and a large desk monitor. */
const SIZES = [
  [780, 515],
  [1100, 700],
  [1440, 900],
  [1920, 1080],
  [2560, 1440],
] as const;
/** SHOTS=<folder> also keeps a picture of every page. */
const SHOTS = process.env.SHOTS;

/** What is cut off, on top of each other or left empty on the page as it stands. */
function faults(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found = new Set<string>();
    const name = (e: Element) =>
      `${e.tagName.toLowerCase()} "${(e.getAttribute('aria-label') ?? e.textContent ?? '').trim().slice(0, 40)}"`;
    const seen = (e: Element) => e.checkVisibility({ visibilityProperty: true }) && !e.closest('.sr-only, .react-flow');
    const root = document.documentElement;
    if (root.scrollWidth > innerWidth || root.scrollHeight > innerHeight) found.add('the window itself scrolls');
    const all = [...document.querySelectorAll('#root *, [role=dialog], [role=dialog] *')].filter(seen);

    for (const e of all) {
      const style = getComputedStyle(e);
      // Wide tables may scroll sideways inside their own box. Nothing else may.
      if (
        e.scrollWidth > e.clientWidth + 1 &&
        /auto|scroll/.test(style.overflowX) &&
        !e.matches('.overflow-x-auto, textarea, pre')
      )
        found.add(`scrolls sideways: ${name(e)}`);
    }
    // Text that is not meant to be shortened has to fit into its box.
    const texts = all.filter((e) => e.matches('button, label, h1, h2, h3, th, dt, dd, [role=tab], [role=radio], span'));
    for (const e of texts) {
      if (getComputedStyle(e).textOverflow === 'ellipsis' || e.querySelector('.truncate')) continue;
      if (getComputedStyle(e).display === 'inline' || !e.textContent?.trim()) continue;
      if (e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1) found.add(`cut off: ${name(e)}`);
    }
    // A name that is shortened still says something.
    for (const e of all.filter((x) => x.matches('.truncate')))
      if (e.scrollWidth > e.clientWidth + 1 && e.clientWidth < 40) found.add(`too short to read: ${name(e)}`);
    // Controls and headings never lie on top of each other or outside the box that holds them.
    const solid = all.filter(
      (e) => e.matches('button, input, textarea, label, h2, h3') && !e.closest('[data-testid=stations] button *'),
    );
    const visible = solid.flatMap((e) => {
      let { left, top, right, bottom } = e.getBoundingClientRect();
      for (let p = e.parentElement; p; p = p.parentElement) {
        if (getComputedStyle(p).overflow === 'visible') continue;
        const box = p.getBoundingClientRect();
        left = Math.max(left, box.left);
        top = Math.max(top, box.top);
        right = Math.min(right, box.right);
        bottom = Math.min(bottom, box.bottom);
      }
      return right - left > 2 && bottom - top > 2 ? [{ e, left, top, right, bottom }] : [];
    });
    const dialog = document.querySelector('[role=dialog]');
    for (const [i, a] of visible.entries())
      for (const b of visible.slice(i + 1)) {
        if (a.e.contains(b.e) || b.e.contains(a.e)) continue;
        if (dialog && dialog.contains(a.e) !== dialog.contains(b.e)) continue;
        if (a.e.closest('.sticky, .absolute, .fixed') !== b.e.closest('.sticky, .absolute, .fixed')) continue;
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > 2 && h > 2) found.add(`on top of each other: ${name(a.e)} and ${name(b.e)}`);
      }
    // Panels and charts use the whole width, in every row.
    for (const grid of all.filter((e) => e.matches('[data-full-rows]'))) {
      const box = grid.getBoundingClientRect();
      const rows = new Map<number, number>();
      for (const c of grid.children) {
        const r = c.getBoundingClientRect();
        rows.set(Math.round(r.top), Math.max(rows.get(Math.round(r.top)) ?? 0, r.right));
      }
      for (const right of rows.values())
        if (right < box.right - 2) found.add(`${Math.round(box.right - right)} px empty beside ${name(grid)}`);
    }
    for (const body of all.filter((e) => e.matches('[data-testid=page-body]'))) {
      const room = body.getBoundingClientRect();
      const pane = body.closest('.overflow-auto')?.getBoundingClientRect();
      if (pane && room.width < pane.width - 20)
        found.add(`the page leaves ${Math.round(pane.width - room.width)} px empty`);
      for (const c of body.children)
        if (!c.matches('p, h2') && c.getBoundingClientRect().width < room.width - 45) found.add(`narrow: ${name(c)}`);
    }
    return [...found];
  });
}

/** Korean on the page, also where only a pointer or a screen reader finds it. */
const korean = (page: Page) =>
  page.evaluate(() =>
    [
      document.body.textContent ?? '',
      ...[...document.querySelectorAll('[title], [aria-label], input, textarea')].flatMap((e) => [
        e.getAttribute('title') ?? '',
        e.getAttribute('aria-label') ?? '',
        e.getAttribute('placeholder') ?? '',
        (e as HTMLInputElement).value ?? '',
      ]),
    ]
      .join('\n')
      .split('\n')
      .filter((x) => /[가-힣]/.test(x)),
  );

const tab = (page: Page, n: number) => page.getByRole('tab').nth(n).click();
const nav = (page: Page, to: string) => page.getByTestId(`nav-${to}`).click();
/** The mark for unsaved work makes a header its widest. */
const change = (page: Page, input: Locator) => input.pressSequentially('x').then(() => page.waitForTimeout(50));
const undo = async (page: Page, t: Locale) => {
  await page.keyboard.press('Backspace');
  await expect(page.getByText(t.common.unsaved, { exact: true })).toHaveCount(0);
};
/** Every page and every tab of it, with something in it. */
const STOPS: [string, (page: Page) => Promise<unknown>, after?: (page: Page, t: Locale) => Promise<unknown>][] = [
  ['monitor', (p) => nav(p, 'monitor').then(() => tab(p, 0))],
  ['monitor-errors', (p) => tab(p, 1)],
  ['designer', (p) => nav(p, 'designer')],
  [
    'designer-step',
    (p) =>
      p
        .getByTestId('canvas')
        .locator('.react-flow__node')
        .nth(2)
        .click({ position: { x: 20, y: 12 } }),
  ],
  ['workflow', (p) => nav(p, 'workflow')],
  ['pipeline', (p) => nav(p, 'pipeline')],
  ['pipeline-unsaved', (p) => change(p, p.getByTestId('flow-properties').getByRole('textbox').first()), undo],
  ['lines', (p) => nav(p, 'lines')],
  ['lines-station', (p) => p.getByTestId('station').nth(4).click()],
  ['loads', (p) => nav(p, 'loads')],
  ['loads-unsaved', (p) => change(p, p.getByTestId('page-body').getByRole('textbox').first()), undo],
  ['runs', (p) => nav(p, 'runs')],
  ['runs-steps', (p) => tab(p, 1)],
  ['runs-flow', (p) => tab(p, 2)],
  ['runs-messages', (p) => tab(p, 3)],
  ['systems', (p) => nav(p, 'systems')],
  ['systems-channel', (p) => p.getByTestId('system-channels').getByRole('button').first().click()],
  ['systems-behavior', (p) => tab(p, 1)],
  ['systems-live', (p) => tab(p, 2)],
  ['interfaces', (p) => nav(p, 'interfaces')],
  ['interfaces-schemas', (p) => tab(p, 1)],
  ['interfaces-mappings', (p) => tab(p, 2)],
  ['environments', (p) => nav(p, 'environments')],
  ['settings', (p) => nav(p, 'settings')],
];

async function resize(app: ElectronApplication, page: Page, [w, h]: readonly [number, number]) {
  await app.evaluate(
    ({ BrowserWindow }, size) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      // There is no frame here, so the smallest content is a little less than the smallest window.
      window.setMinimumSize(700, 500);
      window.setContentSize(...size);
    },
    [w, h] as [number, number],
  );
  // Some window managers give a pixel less.
  await expect
    .poll(() => page.evaluate((x) => Math.max(Math.abs(innerWidth - x[0]!), Math.abs(innerHeight - x[1]!)), [w, h]))
    .toBeLessThan(3);
}

for (const lang of ['ko', 'en'] as const)
  test(`every page fits every window in ${lang === 'ko' ? 'Korean' : 'English'}`, async ({ dataDir }) => {
    test.setTimeout(300_000);
    const t = lang === 'ko' ? ko : en;
    const { app, page, problems } = await launch(dataDir, {}, lang);
    const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
    await press(t.welcome.sample);
    await expect(page.getByTestId('node-start')).toBeVisible();
    await press(t.designer.run);
    await expect(page.getByTestId('run-state')).toContainText(t.runs.status.passed, { timeout: 30_000 });
    for (const [to, start, there] of [
      ['pipeline', t.designer.startStream, 'stream-state'],
      ['lines', t.lines.start, 'line-live'],
      ['loads', t.loads.start, 'load-live'],
    ] as const) {
      await nav(page, to);
      await press(start);
      await expect(page.getByTestId(there)).toBeVisible();
    }
    await startFailing(page, lang, 200);
    const report: string[] = [];
    for (const size of SIZES) {
      await resize(app, page, size);
      for (const [stop, open, after] of STOPS) {
        await open(page);
        await page.waitForTimeout(150);
        for (const f of await faults(page)) report.push(`${size.join('x')} ${stop}: ${f}`);
        const left = lang === 'en' ? await korean(page) : [];
        if (left.length > 0) report.push(`${stop} is not all English: ${left.slice(0, 3).join(' | ')}`);
        if (SHOTS) {
          mkdirSync(`${SHOTS}/${lang}`, { recursive: true });
          await page.screenshot({ path: `${SHOTS}/${lang}/${size[0]}-${stop}.png` });
        }
        await after?.(page, t);
      }
    }
    await app.close();
    expect(report).toEqual([]);
    expect(problems).toEqual([]);
  });
