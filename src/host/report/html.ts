import { metricLabel, metricValue } from '../../shared/metric-names.ts';
import { bindings, channelStats, clip, clock, stamp, text } from './stats.ts';
import { WORDS } from './words.ts';
import type { Curve, ReportData } from './writer.ts';

const MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => MAP[c]!);
const ms = (n: number) =>
  n < 10 ? n.toFixed(2) : n < 1000 ? n.toFixed(0) : n.toLocaleString('en', { maximumFractionDigits: 0 });

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#17211f;--soft:#5b6866;--line:#d8dfdd;--panel:#f4f7f6;--ok:#12703a;--bad:#b3261e;--accent:#0b6b66}
@media (prefers-color-scheme:dark){:root{--bg:#141b1b;--fg:#e8eeec;--soft:#a2b0ad;--line:#33403e;--panel:#1d2726;--ok:#6cc890;--bad:#f2928a;--accent:#6fcac3}}
@media print{:root{--bg:#fff;--fg:#000;--soft:#444;--line:#bbb;--panel:#f4f4f4;--ok:#12703a;--bad:#b3261e}details{break-inside:avoid}}
*{box-sizing:border-box}body{margin:0 auto;max-width:1200px;padding:32px 24px 64px;background:var(--bg);color:var(--fg);font:14px/1.55 system-ui,"Segoe UI","Apple SD Gothic Neo","Malgun Gothic",sans-serif;word-break:keep-all;overflow-wrap:anywhere}
h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:36px 0 10px;padding-top:16px;border-top:1px solid var(--line)}.soft{color:var(--soft)}.ok{color:var(--ok)}.bad{color:var(--bad)}
.status{font-weight:600;font-size:16px}table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;padding:5px 10px 5px 0;border-bottom:1px solid var(--line)}th{color:var(--soft);font-weight:500;font-size:12px;white-space:nowrap}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}code,pre{font:12px/1.5 ui-monospace,Consolas,Menlo,monospace}pre{margin:4px 0;padding:8px;background:var(--panel);white-space:pre-wrap;max-height:320px;overflow:auto}
.facts{display:flex;flex-wrap:wrap;gap:12px 40px;margin:16px 0}.facts dt{font-size:12px;color:var(--soft)}.facts dd{margin:0;font-weight:500}
.first{border:1px solid var(--bad);padding:10px 14px;margin:16px 0}details{border-bottom:1px solid var(--line)}summary{cursor:pointer;padding:6px 0;display:flex;gap:12px}summary>:nth-child(3){flex:1}details>div{padding:4px 0 12px 20px}figure{margin:0}figcaption{font-size:12px;color:var(--soft);display:flex;justify-content:space-between}.charts{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:20px 28px}svg{width:100%;height:96px;display:block;background:var(--panel)}.bar{display:inline-block;height:8px;background:var(--accent);min-width:1px}
`;

/** One file that opens anywhere: no script, no links, nothing loaded from outside. */
export function renderHtml(data: ReportData): string {
  const { run, snapshot, steps, messages, flows, language, started } = data;
  const w = WORDS[language];
  const s = run.summary;
  const status = (x: keyof typeof w.statuses) =>
    `<span class="${x === 'passed' ? 'ok' : x === 'failed' || x === 'aborted' ? 'bad' : 'soft'}">${esc(w.statuses[x])}</span>`;
  const fact = (k: string, v: string) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`;
  const table = (heads: [string, boolean?][], rows: string[][]) =>
    `<table><thead><tr>${heads.map(([h, num]) => `<th${num ? ' class="num"' : ''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows
      .map((r) => `<tr>${r.map((c, i) => `<td${heads[i]![1] ? ' class="num"' : ''}>${c}</td>`).join('')}</tr>`)
      .join('')}</tbody></table>`;
  const channelName = new Map(snapshot.defs.channels.map((c) => [c.id, c.name]));
  const cut = (shown: number, total: number) =>
    shown < total ? `<p class="soft">${esc(w.cut(shown, total))}</p>` : '';
  const failed = steps.items.filter((x) => x.status === 'failed');
  const slowest = Math.max(1, ...flows.map((f) => f.durationMs));

  const figures = (r: typeof run) => {
    const items = Object.entries(r.summary?.metrics ?? {});
    return items.length === 0
      ? ''
      : `<dl class="facts">${items.map(([k, v]) => fact(metricLabel(k, language), esc(metricValue(k, v)))).join('')}</dl>`;
  };
  const chart = ({ metric, points }: Curve, of: string) => {
    const top = Math.max(...points.map(([, v]) => v), 1e-9);
    const [from, to] = [points[0]![0], points.at(-1)![0]];
    const line = points
      .map(
        ([ts, v]) => `${(((ts - from) / Math.max(1, to - from)) * 600).toFixed(1)},${(94 - (v / top) * 88).toFixed(1)}`,
      )
      .join(' ');
    const title = `${of} · ${metricLabel(metric, language)}`;
    return `<figure><figcaption><span>${esc(title)}</span><span>${esc(w.slowest)} ${esc(metricValue(metric, top))}</span></figcaption><svg viewBox="0 0 600 96" preserveAspectRatio="none" role="img" aria-label="${esc(title)}"><polyline points="${line}" fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg></figure>`;
  };

  const step = (
    x: (typeof steps.items)[number],
    open: boolean,
  ) => `<details${open ? ' open' : ''}><summary>${status(x.status)}<b>${esc(x.label || x.kind)}${x.iteration ? ` <span class="soft">#${esc(x.iteration)}</span>` : ''}</b><span class="${x.status === 'failed' ? 'bad' : 'soft'}">${esc(clip(x.message, 300))}</span><span class="num">${ms(x.durationMs)} ms</span></summary><div>
${x.correlationId ? `<div class="soft">${esc(w.correlation)} <code>${esc(x.correlationId)}</code> · ${esc(w.attempts)} ${x.attempts}</div>` : ''}
${
  x.assertions.length
    ? table(
        [[w.result], [w.checks], [w.expected], [w.actual]],
        x.assertions.map((a) => [
          status(a.passed ? 'passed' : 'failed'),
          esc(a.name),
          `<code>${esc(clip(a.expected, 1000))}</code>`,
          `<code>${esc(clip(a.actual, 1000))}</code>`,
        ]),
      )
    : ''
}
${x.data === null || x.data === undefined ? '' : `<pre>${esc(clip(typeof x.data === 'string' ? x.data : JSON.stringify(x.data, null, 2), 4000))}</pre>`}</div></details>`;

  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${esc(run.scenarioName)} · ${esc(w.title)}</title><style>${CSS}</style></head><body>
<h1>${esc(run.scenarioName)}</h1><p class="soft">${esc(w.kinds[run.kind])} · ${esc(w.title)} · FlowCraft</p>
<p class="status">${status(run.status)}</p>
<dl class="facts">${fact(w.environment, esc(run.environmentName))}${fact(w.mode, esc(run.mode[0]!.toUpperCase() + run.mode.slice(1)))}${fact(w.started, esc(stamp(run.startedAt, language)))}${run.finishedAt ? fact(w.duration, `${ms(run.finishedAt - run.startedAt)} ms`) : ''}</dl>
${s?.firstError ? `<div class="first"><b class="bad">${esc(w.firstError)}</b><div>${esc(s.firstError)}</div></div>` : ''}
<h2>${esc(w.summary)}</h2>
${
  s
    ? table(
        [[''], [w.total, true], [w.passed, true], [w.failed, true], [w.skipped, true]],
        [
          [
            esc(w.steps),
            s.steps.total.toLocaleString(),
            s.steps.passed.toLocaleString(),
            s.steps.failed.toLocaleString(),
            s.steps.skipped.toLocaleString(),
          ],
          [
            esc(w.checks),
            s.assertions.total.toLocaleString(),
            (s.assertions.total - s.assertions.failed).toLocaleString(),
            s.assertions.failed.toLocaleString(),
            '',
          ],
          [esc(w.messages), s.messages.toLocaleString(), '', '', ''],
        ],
      )
    : ''
}
${figures(run)}
${
  started.length
    ? `<h2>${esc(w.children)}</h2>${started.map((r) => `<h3>${esc(r.scenarioName)} <span class="soft">${esc(w.kinds[r.kind])}</span> ${status(r.status)}</h3>${figures(r)}`).join('')}`
    : ''
}
${data.curves.length ? `<h2>${esc(w.curves)}</h2><div class="charts">${data.curves.map((c) => chart(c, c.of || w.app)).join('')}</div>` : ''}
<h2>${esc(w.systems)}</h2>${table(
    [[w.system], [w.kind], [w.mode]],
    bindings(data).map((b) => [esc(b.name), esc(b.role), esc(b.binding === 'real' ? w.real : w.virtual)]),
  )}
<h2>${esc(w.latency)}</h2>${table(
    [
      [w.system],
      [w.channel],
      [w.messages, true],
      [w.error, true],
      [w.responses, true],
      [w.average, true],
      ['p95', true],
      [w.slowest, true],
    ],
    channelStats(data).map((c) => [
      esc(c.system),
      esc(c.channel),
      String(c.messages),
      String(c.errors),
      String(c.responses),
      ...(c.responses ? [ms(c.average), ms(c.p95), ms(c.max)] : ['', '', '']),
    ]),
  )}
${
  failed.length
    ? `<h2>${esc(w.failures)} (${failed.length})</h2>${failed
        .slice(0, 200)
        .map((x) => step(x, true))
        .join('')}`
    : ''
}
<h2>${esc(w.steps)} (${steps.total.toLocaleString()})</h2>${cut(steps.items.length, steps.total)}${steps.items.map((x) => step(x, false)).join('')}
<h2>${esc(w.flows)}</h2>${table(
    [[w.correlation], [w.messages, true], [w.error, true], [`${w.duration} (ms)`, true], ['']],
    flows
      .slice(0, 50)
      .map((f) => [
        `<code>${esc(f.correlationId)}</code>`,
        String(f.messages),
        String(f.errors),
        ms(f.durationMs),
        `<span class="bar" style="width:${((f.durationMs / slowest) * 160).toFixed(0)}px"></span>`,
      ]),
  )}
<h2>${esc(w.messages)} (${messages.total.toLocaleString()})</h2>${cut(messages.items.length, messages.total)}${table(
    [[w.time], [w.channel], [w.side], [w.direction], [w.address], [w.code], [w.payload], ['ms', true]],
    messages.items.map((m) => [
      `<code>${clock(m.ts)}</code>`,
      esc(channelName.get(m.channelId) ?? ''),
      esc(m.side === 'peer' ? w.peer : w.systemSide),
      esc(m.direction === 'in' ? w.in : w.out),
      `<code>${esc(clip(m.address || m.operation, 200))}</code>`,
      esc(m.status),
      `${m.faults.length ? `<b class="bad">${esc(m.faults.join(', '))}</b> ` : ''}${m.error ? `<span class="bad">${esc(m.error)}</span> ` : ''}<code>${esc(clip(text(m.payload), 500))}</code>`,
      m.durationMs > 0 ? ms(m.durationMs) : '',
    ]),
  )}
</body></html>`;
}
