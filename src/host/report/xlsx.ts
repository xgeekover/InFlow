import writeExcelFile, { type CellObject, type Row } from 'write-excel-file/node';
import { metricLabel, metricUnit } from '../../shared/metric-names.ts';
import { bindings, channelStats, clip, stamp, text } from './stats.ts';
import { WORDS } from './words.ts';
import type { ReportData } from './writer.ts';

type Value = string | number | boolean | Date | null | undefined;
/** Excel's own limit for one cell. */
const MAX_CELL = 32_000;
// XML cannot hold these characters at all, whatever the escaping. Half of a surrogate pair counts too.
const FORBIDDEN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are exactly what has to go
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** A cell holds no time zone and the library writes UTC, so the PC's own clock time is passed as if it were UTC. */
const wallClock = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000);

/** Text is always written as text, so a payload that begins with `=` stays a payload. */
function cell(value: Value, style: Partial<CellObject> = {}): CellObject | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number')
    return { ...style, type: Number, value: Number.isFinite(value) ? value : 0 } as CellObject;
  if (value instanceof Date)
    return { ...style, type: Date, value: wallClock(value), format: 'yyyy-mm-dd hh:mm:ss' } as CellObject;
  return { ...style, type: String, value: clip(String(value).replace(FORBIDDEN, '\ufffd'), MAX_CELL) } as CellObject;
}
const head = (names: string[]): Row => names.map((n) => cell(n, { fontWeight: 'bold', backgroundColor: '#DDE9E7' }));
const rows = (values: Value[][]): Row[] => values.map((r) => r.map((v) => cell(v)));

export async function writeXlsx(data: ReportData, path: string): Promise<void> {
  const { run, snapshot, steps, messages, language } = data;
  const w = WORDS[language];
  const s = run.summary;
  const label = (x: string) => cell(x, { fontWeight: 'bold' });
  const note = (shown: number, total: number): Row[] =>
    shown < total ? [[cell(w.cut(shown, total), { textColor: '#B3261E' })]] : [];
  const systemOf = new Map(snapshot.defs.systems.map((x) => [x.id, x.name]));
  const channelOf = new Map(snapshot.defs.channels.map((x) => [x.id, x.name]));
  const round = (n: number) => Math.round(n * 1000) / 1000;

  const summary: Row[] = [
    [label(w.kinds[run.kind]), cell(run.scenarioName)],
    [
      label(w.status),
      cell(w.statuses[run.status], { fontWeight: 'bold', textColor: run.status === 'passed' ? '#12703A' : '#B3261E' }),
    ],
    [label(w.environment), cell(run.environmentName)],
    [label(w.mode), cell(run.mode)],
    [label(w.started), cell(stamp(run.startedAt, language))],
    ...(run.finishedAt ? [[label(`${w.duration} (ms)`), cell(run.finishedAt - run.startedAt)]] : []),
    ...(s?.firstError ? [[label(w.firstError), cell(s.firstError)]] : []),
    [],
    ...(s
      ? [
          head(['', w.total, w.passed, w.failed, w.skipped]),
          ...rows([
            [w.steps, s.steps.total, s.steps.passed, s.steps.failed, s.steps.skipped],
            [w.checks, s.assertions.total, s.assertions.total - s.assertions.failed, s.assertions.failed],
            [w.messages, s.messages],
          ]),
          [],
        ]
      : []),
    head([w.system, w.kind, w.mode]),
    ...rows(bindings(data).map((b) => [b.name, b.role, b.binding === 'real' ? w.real : w.virtual])),
    [],
    head([w.system, w.channel, w.messages, w.error, w.responses, `${w.average} (ms)`, 'p95 (ms)', `${w.slowest} (ms)`]),
    ...rows(
      channelStats(data).map((c) => [
        c.system,
        c.channel,
        c.messages,
        c.errors,
        c.responses,
        ...(c.responses ? [round(c.average), round(c.p95), round(c.max)] : []),
      ]),
    ),
  ];
  const figures: Row[] = [run, ...data.started].flatMap((r) => {
    const items = Object.entries(r.summary?.metrics ?? {});
    if (items.length === 0) return [];
    return [
      [label(r.scenarioName), cell(w.kinds[r.kind]), cell(w.statuses[r.status])],
      ...rows(items.map(([k, v]) => [metricLabel(k, language), round(v), metricUnit(k)])),
      [],
    ];
  });
  const curveRows: Row[] = [
    head([w.time, w.name, w.figures, w.count, '']),
    ...rows(
      data.curves.flatMap((c) =>
        c.points.map(([ts, v]) => [
          new Date(ts),
          c.of || w.app,
          metricLabel(c.metric, language),
          round(v),
          metricUnit(c.metric),
        ]),
      ),
    ),
  ];
  const stepRows: Row[] = [
    head([w.time, w.name, w.kind, w.iteration, w.result, `${w.duration} (ms)`, w.attempts, w.message, w.correlation]),
    ...rows(
      steps.items.map((x) => [
        new Date(x.startedAt),
        x.label || x.kind,
        x.kind,
        x.iteration,
        w.statuses[x.status],
        round(x.durationMs),
        x.attempts,
        x.message,
        x.correlationId,
      ]),
    ),
    ...note(steps.items.length, steps.total),
  ];
  const checkRows: Row[] = [
    head([w.name, w.iteration, w.result, w.checks, w.expected, w.actual]),
    ...rows(
      steps.items.flatMap((x) =>
        x.assertions.map((a) => [
          x.label || x.kind,
          x.iteration,
          w.statuses[a.passed ? 'passed' : 'failed'],
          a.name,
          a.expected,
          a.actual,
        ]),
      ),
    ),
  ];
  const messageRows: Row[] = [
    head([
      w.time,
      w.correlation,
      w.system,
      w.channel,
      w.side,
      w.direction,
      w.operation,
      w.address,
      w.code,
      `${w.duration} (ms)`,
      w.size,
      w.faults,
      w.error,
      w.payload,
    ]),
    ...rows(
      messages.items.map((m) => [
        new Date(m.ts),
        m.correlationId,
        systemOf.get(m.systemId),
        channelOf.get(m.channelId),
        m.side === 'peer' ? w.peer : w.systemSide,
        m.direction === 'in' ? w.in : w.out,
        m.operation,
        m.address,
        m.status,
        m.durationMs > 0 ? round(m.durationMs) : null,
        m.size,
        m.faults.join(', '),
        m.error,
        text(m.payload),
      ]),
    ),
    ...note(messages.items.length, messages.total),
  ];
  const widths = (...n: number[]) => n.map((width) => ({ width }));
  await writeExcelFile([
    { sheet: w.summary, data: summary, columns: widths(24, 30, 14, 14, 14, 14, 14, 14) },
    ...(figures.length > 0 ? [{ sheet: w.figures, data: figures, columns: widths(30, 16, 12) }] : []),
    ...(data.curves.length > 0
      ? [{ sheet: w.curves, data: curveRows, columns: widths(20, 26, 26, 14, 8), stickyRowsCount: 1 }]
      : []),
    { sheet: w.steps, data: stepRows, columns: widths(20, 28, 12, 10, 10, 14, 8, 50, 38), stickyRowsCount: 1 },
    { sheet: w.checks, data: checkRows, columns: widths(28, 10, 10, 34, 34, 34), stickyRowsCount: 1 },
    {
      sheet: w.messages,
      data: messageRows,
      columns: widths(20, 38, 16, 20, 10, 10, 14, 34, 10, 14, 10, 14, 30, 80),
      stickyRowsCount: 1,
    },
  ]).toFile(path);
}
