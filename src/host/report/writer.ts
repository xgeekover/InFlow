import { Worker } from 'node:worker_threads';
import type { RunSnapshot, StepRow, TraceRow } from '../../shared/ipc.ts';
import type { RunRecord } from '../../shared/model.ts';
import type { StorageClient } from '../storage-client.ts';
import { workerUrl } from '../worker-path.ts';

/** A report has to open on an ordinary PC. The database keeps everything beyond these limits. */
export const MAX_STEPS = 10_000;
export const MAX_MESSAGES = 20_000;

export interface ReportData {
  run: RunRecord;
  snapshot: RunSnapshot;
  steps: { total: number; items: StepRow[] };
  messages: { total: number; items: TraceRow[] };
  flows: { correlationId: string; messages: number; startedAt: number; durationMs: number; errors: number }[];
  language: 'ko' | 'en';
}
export interface ReportJob {
  data: ReportData;
  format: 'html' | 'xlsx';
  path: string;
}

type Rows<T> = { total: number; items: T[] };
async function read<T extends { seq: number }>(
  query: (limit: number, offset: number, onlyProblems: boolean) => Promise<Rows<T>>,
  max: number,
): Promise<Rows<T>> {
  const pages = async (limit: number, onlyProblems: boolean) => {
    const items: T[] = [];
    for (;;) {
      const page = await query(Math.min(1000, limit - items.length), items.length, onlyProblems);
      items.push(...page.items);
      if (page.items.length === 0 || items.length >= Math.min(limit, page.total)) return { total: page.total, items };
    }
  };
  const first = await pages(max, false);
  if (first.total <= max) return first;
  // Failures are what a report is read for, so they are never the part that is left out.
  const problems = await pages(max / 2, true);
  const have = new Set(problems.items.map((i) => i.seq));
  const rest = first.items.filter((i) => !have.has(i.seq)).slice(0, max - have.size);
  return { total: first.total, items: [...problems.items, ...rest].sort((a, b) => a.seq - b.seq) };
}

export async function collect(
  storage: StorageClient,
  run: RunRecord,
  snapshot: RunSnapshot,
  language: 'ko' | 'en',
  maxSteps = MAX_STEPS,
  maxMessages = MAX_MESSAGES,
): Promise<ReportData> {
  const runId = run.id;
  const [steps, messages, flows] = await Promise.all([
    read(
      (limit, offset, failed) =>
        storage.steps({ runId, limit, offset, ...(failed ? { status: 'failed' as const } : {}) }),
      maxSteps,
    ),
    read((limit, offset, onlyProblems) => storage.traces({ runId, limit, offset, onlyProblems }), maxMessages),
    storage.flows(runId, 200),
  ]);
  return { run, snapshot, steps, messages, flows, language };
}

/** Rendering tens of thousands of rows takes seconds, so it gets a thread of its own. */
export async function writeReport(
  storage: StorageClient,
  run: RunRecord,
  snapshot: RunSnapshot,
  format: 'html' | 'xlsx',
  language: 'ko' | 'en',
  path: string,
): Promise<void> {
  const job: ReportJob = { data: await collect(storage, run, snapshot, language), format, path };
  await new Promise<void>((resolve, reject) => {
    const worker = new Worker(workerUrl('report-worker'), { workerData: job, name: 'report', stderr: true });
    let problem: Error | null = null;
    worker.on('error', (e) => {
      problem = e as Error;
    });
    worker.on('exit', (code) =>
      problem || code !== 0 ? reject(problem ?? new Error(`The report stopped with code ${code}`)) : resolve(),
    );
  });
}
