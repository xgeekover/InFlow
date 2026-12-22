import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderHtml } from '../../src/host/report/html.ts';
import { collect, writeReport } from '../../src/host/report/writer.ts';
import type { RunSnapshot } from '../../src/shared/ipc.ts';
import { startControlPlane } from '../helpers/control-plane.ts';
import { unzip } from '../helpers/zip.ts';

const EVIL = '=HYPERLINK("http://x","y")<script>alert(1)</script>\u0001\ud800"&';

describe('reports', () => {
  let wb: Awaited<ReturnType<typeof startControlPlane>>;
  const dir = mkdtempSync(join(tmpdir(), 'wb-report-'));
  let runId = '';
  let snapshot: RunSnapshot;
  beforeAll(async () => {
    wb = await startControlPlane();
    await wb.installSample(200);
    const run = await wb.execute('smp-sc-flow', 'smp-env-sim');
    expect(run.status).toBe('passed');
    snapshot = run.snapshot;
    runId = run.run.id;
    const { items } = await wb.invoke('trace.query', { runId, limit: 1 });
    const { items: steps } = await wb.invoke('run.steps', { runId, limit: 1 });
    // A message and a step that try to break out of the report.
    await wb.storage.append(
      runId,
      [{ ...items[0]!, payload: EVIL, address: EVIL }],
      [
        {
          ...steps[0]!,
          label: EVIL,
          message: EVIL,
          status: 'failed',
          assertions: [{ name: EVIL, passed: false, expected: EVIL, actual: '=1+1' }],
        },
      ],
    );
  });
  afterAll(() => wb.stop());
  const write = async (format: 'html' | 'xlsx', language: 'ko' | 'en') => {
    const path = join(dir, `${language}.${format}`);
    const { run } = await wb.invoke('run.get', { runId });
    await writeReport(wb.storage, run, snapshot, format, language, path);
    expect(existsSync(`${path}.part`)).toBe(false);
    return readFileSync(path);
  };

  it('HTML stands alone and shows hostile text as text', async () => {
    const html = (await write('html', 'ko')).toString('utf8');
    expect(html).toContain('작업지시 전송');
    expect(html).toContain('실패한 단계');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toMatch(/<script|<img|<link|<a |src=|https?:\/\/(?!x&quot;|127\.0\.0\.1)/);
    expect((await write('html', 'en')).toString('utf8')).toContain('Failed steps');
  });

  it('Excel has every sheet, no formula, and valid XML', async () => {
    const files = unzip(await write('xlsx', 'ko'));
    const workbook = files.get('xl/workbook.xml')!;
    for (const name of ['요약', '단계', '확인', '메시지']) expect(workbook).toContain(name);
    const sheets = [...files].filter(([n]) => n.startsWith('xl/worksheets/sheet')).map(([, x]) => x);
    expect(sheets).toHaveLength(4);
    const all = sheets.join('') + (files.get('xl/sharedStrings.xml') ?? '');
    expect(all).not.toContain('<f>');
    expect(all).toContain('=HYPERLINK(');
    expect(all).not.toContain('<script>');
    expect(all).not.toContain('\u0001');
    expect(all.isWellFormed()).toBe(true);
  });

  it('says what it left out and never leaves out a failure', async () => {
    const { run } = await wb.invoke('run.get', { runId });
    const data = await collect(wb.storage, run, snapshot, 'ko', 4, 6);
    expect(data.steps.items).toHaveLength(4);
    expect(data.steps.total).toBeGreaterThan(4);
    expect(data.steps.items.some((s) => s.status === 'failed')).toBe(true);
    expect(data.messages.items).toHaveLength(6);
    expect(renderHtml(data)).toMatch(/전체 \d+건 중 4건만/);
  });

  it('a path that cannot be written is an error, not a crash', async () => {
    const { run } = await wb.invoke('run.get', { runId });
    await expect(writeReport(wb.storage, run, snapshot, 'html', 'ko', join(dir, 'missing', 'x.html'))).rejects.toThrow(
      /ENOENT/,
    );
  });
});
