import { rename, rm, writeFile } from 'node:fs/promises';
import { workerData } from 'node:worker_threads';
import { renderHtml } from '../report/html.ts';
import type { ReportJob } from '../report/writer.ts';
import { writeXlsx } from '../report/xlsx.ts';

const { data, format, path } = workerData as ReportJob;
// The finished file appears in one step, so a failure never leaves half a report behind.
const part = `${path}.part`;
try {
  if (format === 'html') await writeFile(part, renderHtml(data), 'utf8');
  else await writeXlsx(data, part);
  await rename(part, path);
} catch (e) {
  await rm(part, { force: true });
  throw e;
}
