import type { Page } from '@playwright/test';
import { type Channel, LoadTest } from '../../src/shared/model.ts';
import { behavior, rule } from '../helpers/bench.ts';
import { chain, graph } from '../helpers/graph.ts';
import { freePort } from '../helpers/worker-pool.ts';
import { ask } from './app.ts';

const NAMES = {
  ko: ['창고 API', '야간 입고 확인', '포장 라인 인수 시험', '자재 불출 확인', '창고 API 부하', '재고 맞추기'],
  en: ['Warehouse API', 'Night receipts', 'Packing line acceptance', 'Material issue', 'Warehouse load', 'Stock check'],
};
const SEND = { ko: '입고 보고', en: 'Report receipt' };

/** Tests, a workflow and a load that run at the same time, some of which fail. Goes on for about `rounds` seconds. */
export async function startFailing(page: Page, lang: 'ko' | 'en', rounds: number) {
  const [api, receipts, packing, issue, load, stock] = NAMES[lang] as [string, string, string, string, string, string];
  const save = (kind: 'systems' | 'channels' | 'scenarios' | 'workflows' | 'loadTests', value: object) =>
    ask(page, 'entity.save', { kind, value: value as Record<string, unknown> });
  const answers: [string, object][] = [
    ['wh-1', { status: '503', payload: '{"error": "maintenance"}' }],
    ['wh-2', { status: '200' }],
    ['wh-3', { status: '409', payload: '{"error": "not enough stock"}' }],
    ['wh-4', { status: '504' }],
  ];
  for (const [id, reply] of answers) {
    await save('systems', { id, name: `${api} ${id.at(-1)}`, role: 'WMS' });
    await save('channels', {
      id,
      systemId: id,
      name: `${api} ${id.at(-1)}`,
      protocol: 'rest',
      virtualConfig: { port: freePort() },
      ...behavior(rule('**', [{ type: 'reply', ...reply }])),
    } as Partial<Channel>);
  }
  const scenario = (id: string, name: string, channelId: string) => ({
    id,
    name,
    timeoutMs: 600_000,
    graph: graph(
      {
        start: ['start'],
        loop: ['loop', { count: rounds }],
        send: [
          'action',
          {
            channelId,
            operation: 'request',
            params: { method: 'POST' },
            address: '/receipts',
            assertions: [{ left: 'status', op: 'eq', right: '200' }],
          },
          { continueOnFail: true, label: SEND[lang] },
        ],
        rest: ['delay', { ms: 1000 }],
        end: ['end'],
      },
      ['start>loop', 'loop:body>send', 'send>rest', 'rest>loop', 'loop:done>end'],
    ),
  });
  await save('scenarios', scenario('t-receipts', receipts, 'wh-1'));
  await save('scenarios', scenario('t-packing', packing, 'wh-2'));
  await save('scenarios', scenario('t-issue', issue, 'wh-3'));
  await save('workflows', {
    id: 't-stock',
    name: stock,
    graph: chain({ check: ['assert', { assertions: [{ left: 'input.stock', op: 'gte', right: '10' }] }] }),
  });
  await save(
    'loadTests',
    LoadTest.parse({
      id: 't-load',
      name: load,
      channelId: 'wh-4',
      operation: 'request',
      params: { method: 'POST' },
      address: '/stock',
      startRate: 20,
      stages: [{ seconds: rounds, rate: 20 }],
    }),
  );
  for (const scenarioId of ['t-receipts', 't-packing', 't-issue'])
    await ask(page, 'run.start', { scenarioId, environmentId: 'smp-env-sim' });
  await ask(page, 'load.start', { loadTestId: 't-load', environmentId: 'smp-env-sim' });
  for (const n of [3, 7]) await ask(page, 'workflow.start', { workflowId: 't-stock', input: { stock: n } });
  return { receipts, packing, issue, load, stock, send: SEND[lang] };
}
