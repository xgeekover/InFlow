/** Figures that streams, lines, load tests and the monitor report, as the UI and the reports write them. */
type Name = [ko: string, en: string, unit?: 'ms' | 's' | '%' | 'MB' | '/s' | '/h'];

export const METRICS = {
  // streams
  read: ['읽음', 'Read'],
  delivered: ['전달', 'Delivered'],
  filtered: ['걸러냄', 'Filtered out'],
  duplicates: ['중복', 'Duplicates'],
  dead: ['DLQ', 'Dead letters'],
  retries: ['재시도', 'Retries'],
  dropped: ['버림', 'Dropped'],
  reconnects: ['재접속', 'Reconnects'],
  restarts: ['재시작', 'Restarts'],
  queuePeak: ['최대 Queue Depth', 'Peak queue depth'],
  eps: ['평균 처리량', 'Average throughput', '/s'],
  lag: ['Lag', 'Lag'],
  // lines
  created: ['투입', 'Started items'],
  finished: ['완성', 'Finished items'],
  rejected: ['불량', 'Rejected items'],
  inside: ['라인 안', 'In the line'],
  avgLeadMs: ['평균 Lead Time', 'Average lead time', 'ms'],
  perHour: ['시간당 생산', 'Items per hour', '/h'],
  messages: ['메시지', 'Messages'],
  skipped: ['실제 설비라 보내지 않음', 'Not sent, real machine'],
  failures: ['설비 고장', 'Machine failures'],
  // load tests
  sent: ['보냄', 'Sent'],
  ok: ['성공', 'Succeeded'],
  failed: ['실패', 'Failed'],
  rate: ['처리량', 'Throughput', '/s'],
  peakRate: ['최대 처리량', 'Peak throughput', '/s'],
  errorRate: ['오류율', 'Error rate', '%'],
  behindMs: ['목표보다 늦음', 'Behind schedule', 'ms'],
  inFlight: ['처리 중', 'In flight'],
  peakInFlight: ['최대 동시 처리', 'Peak in flight'],
  received: ['끝에 도착', 'Arrived at the far end'],
  lost: ['유실', 'Lost'],
  p50: ['P50', 'P50', 'ms'],
  p95: ['P95', 'P95', 'ms'],
  p99: ['P99', 'P99', 'ms'],
  max: ['최대', 'Maximum', 'ms'],
  e2eP95: ['전 구간 P95', 'End to end P95', 'ms'],
  e2eP99: ['전 구간 P99', 'End to end P99', 'ms'],
  seconds: ['시간', 'Duration', 's'],
  // curves
  perSecond: ['초당 처리', 'Per second', '/s'],
  readPerSecond: ['초당 읽기', 'Read per second', '/s'],
  eventsPerSecond: ['EPS', 'EPS', '/s'],
  workflowsPerSecond: ['초당 업무', 'Workflows per second', '/s'],
  workflows: ['실행 중인 업무', 'Workflows running'],
  workflowsWaiting: ['대기 중인 업무', 'Workflows waiting'],
  queue: ['Queue Depth', 'Queue depth'],
  cpu: ['CPU (core 하나 기준)', 'CPU (of one core)', '%'],
  memoryMb: ['Memory', 'Memory', 'MB'],
  heapMb: ['Heap', 'Heap', 'MB'],
  busy: ['Worker 사용률', 'Worker load', '%'],
  down: ['멈춘 설비', 'Machines down'],
} as const satisfies Record<string, Name>;
export type MetricName = keyof typeof METRICS;

/** Shares are kept as 0 to 1 and shown as percent. */
const SHARES = new Set<string>(['errorRate', 'busy']);

export const metricLabel = (key: string, language: 'ko' | 'en'): string => {
  const m = (METRICS as Record<string, Name>)[key];
  return m ? m[language === 'ko' ? 0 : 1] : key;
};
export const metricUnit = (key: string): string => (METRICS as Record<string, Name>)[key]?.[2] ?? '';
export function metricValue(key: string, value: number): string {
  const v = SHARES.has(key) ? value * 100 : value;
  const digits =
    v !== 0 && Math.abs(v) < 10 && !Number.isInteger(v) ? 2 : Math.abs(v) < 1000 && !Number.isInteger(v) ? 1 : 0;
  const text = v.toLocaleString('en', { maximumFractionDigits: digits });
  const unit = metricUnit(key);
  return unit === '' ? text : unit === '%' || unit.startsWith('/') ? `${text}${unit}` : `${text} ${unit}`;
}
