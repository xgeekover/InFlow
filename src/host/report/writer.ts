import { Worker } from 'node:worker_threads';
import type { MetricPoint, RunSnapshot, StepRow, TraceRow } from '../../shared/ipc.ts';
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
  /** Streams, lines, load tests and workflows that this run has started. */
  started: RunRecord[];
  curves: Curve[];
}
export interface Curve {
  /** The run it belongs to, or empty for the whole app. */
  of: string;
  metric: string;
  points: [ts: number, value: number][];
}
export interface ReportJob {
  data: ReportData;
  format: 'html' | 'xlsx';
  path: string;
}

/** What each kind of run draws, most telling first. */
const CURVES: Partial<Record<RunRecord['kind'], string[]>> = {
  pipeline: ['perSecond', 'p99', 'lag', 'queue', 'heapMb'],
  load: ['perSecond', 'p95', 'p99', 'inFlight', 'failed'],
  line: ['finished', 'inside', 'down'],
};
const APP_CURVES = ['cpu', 'memoryMb'];
const MAX_POINTS = 600;

export const curveOf = (run: RunRecord): string =>
  run.kind === 'load' ? `load:${run.id}` : `${run.kind}:${run.scenarioId}`;

type History = (subject: string, since: number) => Promise<MetricPoint[]>;

async function readCurves(run: RunRecord, started: RunRecord[], history: History): Promise<Curve[]> {
  const until = (run.finishedAt ?? Date.now()) + 1500;
  const curves: Curve[] = [];
  const add = async (of: string, subject: string, since: number, metrics: string[]) => {
    const points = (await history(subject, since)).filter((p) => p.ts <= until);
    if (points.length < 2) return;
    const every = Math.ceil(points.length / MAX_POINTS);
    const some = points.filter((_, i) => i % every === 0);
    for (const metric of metrics) {
      const values = some.map((p): [number, number] => [p.ts, p[metric] ?? 0]);
      if (values.some(([, v]) => v !== 0)) curves.push({ of, metric, points: values });
    }
  };
  for (const r of [run, ...started].slice(0, 10)) {
    const metrics = CURVES[r.kind];
    if (metrics) await add(r.scenarioName, curveOf(r), r.startedAt, metrics);
  }
  await add('', 'app', run.startedAt, APP_CURVES);
  return curves;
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
  history: History = async () => [],
): Promise<ReportData> {
  const runId = run.id;
  const [steps, messages, flows, started] = await Promise.all([
    read(
      (limit, offset, failed) =>
        storage.steps({ runId, limit, offset, ...(failed ? { status: 'failed' as const } : {}) }),
      maxSteps,
    ),
    read((limit, offset, onlyProblems) => storage.traces({ runId, limit, offset, onlyProblems }), maxMessages),
    storage.flows(runId, 200),
    storage.runs({ origin: `run ${runId}`, limit: 100, offset: 0 }),
  ]);
  const curves = await readCurves(run, started.items, history);
  return { run, snapshot, steps, messages, flows, language, started: started.items, curves };
}

/** Rendering tens of thousands of rows takes seconds, so it gets a thread of its own. */
export async function writeReport(
  storage: StorageClient,
  run: RunRecord,
  snapshot: RunSnapshot,
  format: 'html' | 'xlsx',
  language: 'ko' | 'en',
  path: string,
  history?: History,
): Promise<void> {
  const data = await collect(storage, run, snapshot, language, MAX_STEPS, MAX_MESSAGES, history);
  const job: ReportJob = { data, format, path };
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
