import type { Language } from '../shared/ipc.ts';
import {
  Channel,
  type EntityKind,
  type EntityOf,
  Environment,
  FlowGraph,
  InterfaceDef,
  Line,
  LoadTest,
  Mapping,
  MessageSchema,
  type NodeKind,
  Pipeline,
  Scenario,
  System,
  Workflow,
} from '../shared/model.ts';
import { SAMPLE_EN } from './sample-en.ts';

/** A working factory to start from. Everything runs on this PC except the scenario with a real Kafka and database. */

type NodeSpec = [kind: NodeKind, label: string, step: number, lane: number, data?: Record<string, unknown>];
function graph(nodes: Record<string, NodeSpec>, edges: string[]): FlowGraph {
  return FlowGraph.parse({
    nodes: Object.entries(nodes).map(([id, [kind, label, step, lane, data = {}]]) => ({
      id,
      kind,
      label,
      x: lane * 260,
      y: step * 130,
      data,
    })),
    edges: edges.map((e) => {
      const [from, target] = e.split('>') as [string, string];
      const [source, handle = 'out'] = from.split(':') as [string, string?];
      return { id: `${source}-${handle}-${target}`, source, target, handle };
    }),
  });
}
const eq = (left: string, right: string, name = '') => ({ left, op: 'eq', right, name });
const rule = (id: string, name: string, address: string, actions: Record<string, unknown>[], when: unknown[] = []) => ({
  id,
  name,
  address,
  actions,
  when: { items: when },
});

const systems = [
  { id: 'smp-erp', name: 'ERP', role: 'ERP', description: '생산 실적을 받는 시스템' },
  { id: 'smp-mes', name: 'MES', role: 'MES', description: '작업지시를 접수하는 시스템' },
  { id: 'smp-robot', name: 'Robot Cell', role: 'ROBOT', description: '작업을 받아 수행하고 완료를 알리는 로봇' },
  { id: 'smp-plc', name: 'Line PLC', role: 'PLC', description: '라인 상태를 OPC UA로 제공하는 설비' },
  { id: 'smp-cell', name: '조립 설비', role: 'PLC', description: '가상 라인의 설비들이 신호를 내보내는 곳' },
  { id: 'smp-db', name: 'Result DB', role: 'DB', description: '실적을 저장하는 데이터베이스' },
].map((s) => System.parse(s));

const channels = [
  {
    id: 'smp-mes-api',
    systemId: 'smp-mes',
    name: 'MES API',
    protocol: 'rest',
    realConfig: { baseUrl: '{{env.MES_URL}}' },
    virtualConfig: { host: '127.0.0.1', port: 18081, basePath: '/api' },
    behavior: {
      rules: [
        rule('r1', '작업지시 접수', 'POST /work-orders', [
          {
            type: 'reply',
            status: '201',
            payload:
              '{\n  "orderNo": "{{request.payload.orderNo}}",\n  "line": "L1",\n  "qty": {{request.payload.qty}},\n  "status": "RELEASED"\n}',
          },
        ]),
        rule('r2', '생산 현황', 'GET /production', [
          {
            type: 'reply',
            status: '200',
            payload:
              '[\n  {"line": "L1", "item": "DOOR-FR", "good": 118, "bad": 3},\n  {"line": "L2", "item": "DOOR-RR", "good": 96, "bad": 1}\n]',
          },
        ]),
        rule('r3', '품질 보류', 'POST /holds', [
          {
            type: 'reply',
            status: '201',
            payload: '{"holdNo": "H-{{$seq 5}}", "itemId": "{{request.payload.itemId}}"}',
          },
        ]),
        rule('r4', '부하 시험용', 'POST /echo', [{ type: 'reply', status: '200', payload: '{"ok": true}' }]),
      ],
    },
  },
  {
    id: 'smp-erp-api',
    systemId: 'smp-erp',
    name: 'ERP 실적 API',
    protocol: 'rest',
    realConfig: { baseUrl: '{{env.ERP_URL}}' },
    virtualConfig: { host: '127.0.0.1', port: 18082, basePath: '/erp' },
    behavior: {
      rules: [
        rule('r1', '실적 접수', 'POST /results', [
          { type: 'reply', status: '200', payload: '{"accepted": true, "orderNo": "{{request.payload.orderNo}}"}' },
        ]),
        rule('r2', '완성 실적', 'POST /finished', [{ type: 'reply', status: '200', payload: '{"accepted": true}' }]),
      ],
    },
  },
  {
    id: 'smp-robot-ws',
    systemId: 'smp-robot',
    name: 'Robot 명령',
    protocol: 'websocket',
    realConfig: { url: '{{env.ROBOT_URL}}' },
    virtualConfig: { host: '127.0.0.1', port: 18083, path: '/robot' },
    correlation: { source: 'payload', key: 'traceId' },
    behavior: {
      rules: [
        rule(
          'r1',
          '작업 수행',
          '',
          [
            {
              type: 'reply',
              payload: '{"event": "ACK", "jobId": "{{request.payload.jobId}}", "traceId": "{{correlationId}}"}',
            },
            {
              type: 'send',
              delayMs: 400,
              payload:
                '{"event": "DONE", "jobId": "{{request.payload.jobId}}", "goodQty": {{request.payload.quantity}}, "traceId": "{{correlationId}}"}',
            },
          ],
          [{ left: 'request.payload.command', op: 'eq', right: 'START' }],
        ),
      ],
    },
  },
  {
    id: 'smp-plc-ua',
    systemId: 'smp-plc',
    name: 'PLC OPC UA',
    protocol: 'opcua',
    realConfig: { url: '{{env.PLC_URL}}', monitor: 'ns=1;s=Line1.State' },
    virtualConfig: {
      host: '127.0.0.1',
      port: 48401,
      path: '/UA/Line1',
      nodes: 'ns=1;s=Line1.Command | String | NONE\nns=1;s=Line1.State | String | IDLE\nns=1;s=Line1.Count | Int32 | 0',
      peerMonitor: 'ns=1;s=Line1.State',
      samplingMs: 50,
    },
    correlation: { source: 'none', key: '' },
    behavior: {
      rules: [
        rule(
          'r1',
          '라인 가동',
          'ns=1;s=Line1.Command',
          [
            { type: 'send', address: 'ns=1;s=Line1.State', payload: 'RUNNING' },
            { type: 'send', address: 'ns=1;s=Line1.State', payload: 'DONE', delayMs: 300 },
            { type: 'send', address: 'ns=1;s=Line1.State', payload: 'IDLE', delayMs: 700 },
          ],
          [{ left: 'request.payload.value', op: 'eq', right: 'START' }],
        ),
      ],
    },
  },
  {
    id: 'smp-cell-ws',
    systemId: 'smp-cell',
    name: '설비 신호',
    protocol: 'websocket',
    realConfig: { url: '{{env.CELL_URL}}' },
    virtualConfig: { host: '127.0.0.1', port: 18085, path: '/cell' },
    correlation: { source: 'payload', key: 'itemId' },
  },
  {
    id: 'smp-mes-kafka',
    systemId: 'smp-mes',
    name: 'MES 이벤트',
    protocol: 'kafka',
    realConfig: { brokers: '{{env.KAFKA}}', subscribe: 'wb.robot.job' },
    virtualConfig: {
      brokers: '{{env.KAFKA}}',
      createTopics: true,
      subscribe: 'wb.mes.order',
      peerSubscribe: 'wb.robot.job',
    },
    behavior: {
      rules: [
        rule('r1', '로봇 작업 생성', '', [
          {
            type: 'send',
            address: 'wb.robot.job',
            payload:
              '{"jobId": "JOB-{{request.payload.orderNo}}", "orderNo": "{{request.payload.orderNo}}", "quantity": {{request.payload.qty}}}',
          },
        ]),
      ],
    },
  },
  {
    id: 'smp-robot-kafka',
    systemId: 'smp-robot',
    name: 'Robot 이벤트',
    protocol: 'kafka',
    realConfig: { brokers: '{{env.KAFKA}}', subscribe: 'wb.robot.result' },
    virtualConfig: {
      brokers: '{{env.KAFKA}}',
      createTopics: true,
      subscribe: 'wb.robot.job',
      peerSubscribe: 'wb.robot.result',
    },
    behavior: {
      rules: [
        rule('r1', '작업 완료 보고', '', [
          {
            type: 'send',
            delayMs: 200,
            address: 'wb.robot.result',
            payload:
              '{"orderNo": "{{request.payload.orderNo}}", "goodQty": {{request.payload.quantity}}, "result": "OK"}',
          },
        ]),
      ],
    },
  },
  {
    id: 'smp-db-pg',
    systemId: 'smp-db',
    name: '실적 DB',
    protocol: 'postgresql',
    realConfig: { host: '{{env.DB_HOST}}', port: 5432, database: 'inloop', user: 'postgres' },
    virtualConfig: { host: '127.0.0.1', port: 5432, database: 'inloop', user: 'postgres' },
    correlation: { source: 'none', key: '' },
  },
].map((c) => Channel.parse(c));

const schemas = [
  {
    id: 'smp-s-order',
    name: '작업지시',
    format: 'json',
    sample: '{\n  "orderNo": "WO-1001",\n  "item": "DOOR-FR",\n  "qty": 5\n}',
    fields: [
      { path: 'orderNo', type: 'string', required: true, pattern: '^WO-', length: 20, description: '작업지시 번호' },
      { path: 'item', type: 'string', required: true },
      { path: 'qty', type: 'integer', required: true, min: 1, max: 9999 },
    ],
  },
  {
    id: 'smp-s-job',
    name: 'Robot 작업',
    format: 'json',
    sample: '{\n  "command": "START",\n  "jobId": "JOB-WO-1001",\n  "quantity": 5\n}',
    fields: [
      { path: 'command', type: 'string', required: true, enumValues: ['START', 'STOP'] },
      { path: 'jobId', type: 'string', required: true },
      { path: 'quantity', type: 'integer', required: true, min: 1 },
    ],
  },
  {
    id: 'smp-s-result',
    name: '생산 실적',
    format: 'json',
    sample: '{\n  "orderNo": "WO-1001",\n  "goodQty": 5\n}',
    fields: [
      { path: 'orderNo', type: 'string', required: true },
      { path: 'goodQty', type: 'integer', required: true, min: 0 },
    ],
  },
].map((s) => MessageSchema.parse(s));

const mappings = [
  {
    id: 'smp-m-job',
    name: '작업지시 → Robot 작업',
    sourceSchemaId: 'smp-s-order',
    targetSchemaId: 'smp-s-job',
    rules: [
      { target: 'command', source: '{{source.none}}', transform: 'default', arg: 'START' },
      { target: 'jobId', source: 'JOB-{{source.orderNo}}' },
      { target: 'quantity', source: 'qty', transform: 'number' },
    ],
  },
].map((m) => Mapping.parse(m));

const interfaces = [
  {
    id: 'smp-i-order',
    name: 'IF-001 작업지시',
    sourceSystemId: 'smp-erp',
    targetSystemId: 'smp-mes',
    channelId: 'smp-mes-api',
    operation: 'request',
    address: '/work-orders',
    params: { method: 'POST' },
    payload: '{\n  "orderNo": "{{orderNo}}",\n  "item": "DOOR-FR",\n  "qty": 5\n}',
    requestSchemaId: 'smp-s-order',
  },
  {
    id: 'smp-i-job',
    name: 'IF-002 Robot 작업',
    sourceSystemId: 'smp-mes',
    targetSystemId: 'smp-robot',
    channelId: 'smp-robot-ws',
    operation: 'send',
    payload: '{{job}}',
    requestSchemaId: 'smp-s-job',
  },
  {
    id: 'smp-i-result',
    name: 'IF-003 생산 실적',
    sourceSystemId: 'smp-mes',
    targetSystemId: 'smp-erp',
    channelId: 'smp-erp-api',
    operation: 'request',
    address: '/results',
    params: { method: 'POST' },
    payload: '{\n  "orderNo": "{{orderNo}}",\n  "goodQty": {{done.payload.goodQty}}\n}',
    requestSchemaId: 'smp-s-result',
  },
].map((i) => InterfaceDef.parse(i));

const variables = {
  MES_URL: 'http://127.0.0.1:18081/api',
  ERP_URL: 'http://127.0.0.1:18082/erp',
  ROBOT_URL: 'ws://127.0.0.1:18083/robot',
  CELL_URL: 'ws://127.0.0.1:18085/cell',
  PLC_URL: 'opc.tcp://127.0.0.1:48401/UA/Line1',
  KAFKA: '127.0.0.1:9092',
  DB_HOST: '127.0.0.1',
};
const environments = [
  { id: 'smp-env-sim', name: '전부 가상', mode: 'simulation', variables },
  {
    id: 'smp-env-hybrid',
    name: '실제 DB + 가상 ERP·MES·Robot',
    mode: 'hybrid',
    bindings: {
      'smp-db': 'real',
      'smp-erp': 'virtual',
      'smp-mes': 'virtual',
      'smp-robot': 'virtual',
      'smp-plc': 'virtual',
      'smp-cell': 'virtual',
    },
    variables,
  },
  { id: 'smp-env-real', name: '전부 실제', mode: 'real', variables },
].map((e) => Environment.parse(e));

const workflows = [
  {
    id: 'smp-wf-hold',
    name: '품질 이상 처리',
    description: '스트림이 불량을 알리면 시작합니다. 제품마다 MES에 보류를 걸고 파일에 기록합니다.',
    maxConcurrent: 4,
    output: '{"held": {{input.count}}}',
    graph: graph(
      {
        start: ['start', '시작', 0, 0],
        each: ['loop', '불량 제품마다', 1, 0, { kind: 'each', list: '{{input.events}}', newCorrelation: false }],
        hold: [
          'action',
          'MES 보류 등록',
          2,
          1,
          {
            channelId: 'smp-mes-api',
            operation: 'request',
            address: '/holds',
            params: { method: 'POST' },
            payload: '{"itemId": "{{loop.item.payload.itemId}}", "station": "{{loop.item.payload.station}}"}',
            retry: { attempts: 5, delayMs: 500, backoff: 2 },
            assertions: [eq('status', '201', '보류 등록')],
            saveAs: 'hold',
          },
        ],
        log: [
          'file',
          '기록 남기기',
          3,
          1,
          {
            operation: 'append',
            format: 'csv',
            path: 'holds/{{$now yyyyMMdd}}.csv',
            content:
              '[{"time": "{{$now yyyy-MM-dd HH:mm:ss}}", "itemId": "{{loop.item.payload.itemId}}", "holdNo": "{{hold.payload.holdNo}}"}]',
          },
        ],
        end: ['end', '끝', 2, 0],
      },
      ['start>each', 'each:body>hold', 'hold>log', 'log>each', 'each:done>end'],
    ),
  },
  {
    id: 'smp-wf-daily',
    name: '일일 생산 보고',
    description: 'MES에서 생산 현황을 조회해 Excel로 만들고 ERP에 보냅니다. 스케줄을 켜면 매일 08시에 실행됩니다.',
    schedules: [{ id: 'smp-sched', enabled: false, kind: 'cron', cron: '0 8 * * *', missed: 'once' }],
    graph: graph(
      {
        start: ['start', '시작', 0, 0],
        get: [
          'action',
          '생산 현황 조회',
          1,
          0,
          {
            channelId: 'smp-mes-api',
            operation: 'request',
            address: '/production',
            params: { method: 'GET' },
            assertions: [eq('status', '200')],
            saveAs: 'production',
          },
        ],
        fork: ['fork', '동시에', 2, 0],
        file: [
          'file',
          'Excel 만들기',
          3,
          0,
          {
            operation: 'write',
            format: 'xlsx',
            path: 'daily/{{$now yyyyMMdd}}.xlsx',
            content: '{{production.payload}}',
          },
        ],
        erp: [
          'action',
          'ERP에 보내기',
          3,
          1,
          {
            channelId: 'smp-erp-api',
            operation: 'request',
            address: '/finished',
            params: { method: 'POST' },
            payload: '{{production.payload}}',
            retry: { attempts: 5, delayMs: 1000, backoff: 2 },
            assertions: [eq('payload.accepted', 'true')],
          },
        ],
        join: ['join', '모으기', 4, 0],
        end: ['end', '끝', 5, 0],
      },
      ['start>get', 'get>fork', 'fork>file', 'fork>erp', 'file>join', 'erp>join', 'join>end'],
    ),
  },
].map((w) => Workflow.parse(w));

const pipelines = [
  {
    id: 'smp-pl-cell',
    name: '설비 신호 처리',
    description:
      '설비 신호를 계속 받아 완성 실적은 ERP로 보내고, 공정별 작업 수를 집계하고, 불량이 나오면 업무 흐름을 시작합니다.',
    traceSample: 1,
    graph: graph(
      {
        in: ['source', '설비 신호 받기', 0, 1, { channelId: 'smp-cell-ws' }],
        finished: ['filter', '완성만', 1, 0, { when: { items: [eq('payload.event', 'finished')] } }],
        once: ['dedupe', '한 번만', 2, 0, { key: 'payload.itemId' }],
        erp: [
          'sink',
          'ERP 실적',
          3,
          0,
          {
            channelId: 'smp-erp-api',
            operation: 'request',
            address: '/finished',
            params: { method: 'POST' },
            payload: '{"itemId": "{{payload.itemId}}", "line": "{{payload.line}}"}',
            retry: { attempts: 10, delayMs: 200, backoff: 1.5 },
          },
        ],
        work: ['filter', '작업 끝만', 1, 1, { when: { items: [eq('payload.event', 'done')] } }],
        count: ['window', '공정별 2초 집계', 2, 1, { key: 'payload.station', by: 'time', ms: 2000 }],
        mes: [
          'sink',
          'MES에 집계 보내기',
          3,
          1,
          {
            channelId: 'smp-mes-api',
            operation: 'request',
            address: '/echo',
            params: { method: 'POST' },
            payload: '{{payload}}',
          },
        ],
        bad: ['filter', '불량만', 1, 2, { when: { items: [eq('payload.event', 'reject')] } }],
        hold: ['trigger', '품질 이상 처리 시작', 2, 2, { workflowId: 'smp-wf-hold', batchSize: 10, lingerMs: 500 }],
      },
      ['in>finished', 'finished>once', 'once>erp', 'in>work', 'work>count', 'count>mes', 'in>bad', 'bad>hold'],
    ),
  },
].map((p) => Pipeline.parse(p));

const signal = (on: string, event = '') => ({
  on,
  channelId: 'smp-cell-ws',
  actor: 'system',
  operation: 'send',
  ...(event
    ? { payload: `{"event": "${event}", "line": "{{line}}", "station": "{{station.name}}", "itemId": "{{itemId}}"}` }
    : {}),
});
const lines = [
  {
    id: 'smp-ln-door',
    name: '문짝 조립 라인 L1',
    description: '설비 16대가 동시에 움직이며 신호를 냅니다. 용접 로봇은 고장나고, 검사에서는 불량이 나옵니다.',
    items: 40,
    speed: 5,
    itemId: 'DOOR-{{$seq 5}}',
    attributes: { item: 'DOOR-FR' },
    stations: (
      [
        ['투입', 'source', 1000],
        ['Conveyor 1', 'conveyor', 1500, { capacity: 4 }],
        ['프레스', 'machine', 900],
        ['Conveyor 2', 'conveyor', 1500, { capacity: 4 }],
        ['용접 Robot 1', 'robot', 1800, { capacity: 2, mtbfMs: 40_000, mttrMs: 4000 }],
        ['용접 Robot 2', 'robot', 1700, { capacity: 2 }],
        ['중간 Buffer', 'buffer', 200, { capacity: 10 }],
        ['Sealing', 'machine', 900],
        ['Conveyor 3', 'conveyor', 1500, { capacity: 4 }],
        ['도장', 'machine', 2400, { capacity: 3 }],
        ['건조로', 'machine', 6000, { capacity: 8, jitter: 0 }],
        ['Conveyor 4', 'conveyor', 1500, { capacity: 4 }],
        ['Hinge 조립', 'robot', 900],
        ['Vision 검사', 'inspection', 600, { rejectRate: 0.08 }],
        ['Conveyor 5', 'conveyor', 1500, { capacity: 4 }],
        ['배출', 'sink', 1],
      ] as const
    ).map(([name, kind, cycleMs, more = {}], i) => ({
      id: `st${i + 1}`,
      name,
      kind,
      cycleMs,
      ...more,
      events:
        kind === 'machine' || kind === 'robot'
          ? [signal('done'), signal('down'), signal('up')]
          : kind === 'inspection'
            ? [signal('done'), signal('reject')]
            : kind === 'sink'
              ? [signal('enter', 'finished')]
              : [],
    })),
  },
].map((l) => Line.parse(l));

const loadTests = [
  {
    id: 'smp-ld-mes',
    name: 'MES API 초당 1,000건',
    description: '5초 동안 올리고 10초 동안 유지합니다. 도착한 건수를 세어 유실과 중복을 확인합니다.',
    channelId: 'smp-mes-api',
    operation: 'request',
    address: '/echo',
    params: { method: 'POST' },
    stages: [
      { seconds: 5, rate: 1000 },
      { seconds: 10, rate: 1000 },
    ],
    measure: { channelId: 'smp-mes-api', address: 'POST /echo', waitMs: 2000 },
    limits: { minRate: 700, maxP95Ms: 200, maxErrorRate: 0 },
  },
].map((l) => LoadTest.parse(l));

const scenarios = [
  {
    id: 'smp-sc-flow',
    name: '1. 작업지시부터 실적까지',
    description:
      'MES가 작업지시를 받고 Robot과 PLC가 동시에 움직인 뒤 ERP에 실적을 보냅니다. 인터넷과 서버 없이 실행됩니다.',
    graph: graph(
      {
        start: ['start', '시작', 0, 1],
        no: ['set', '작업지시 번호', 1, 1, { values: { orderNo: 'WO-{{$randomInt 1000 9999}}' } }],
        order: [
          'action',
          '작업지시 전송',
          2,
          1,
          {
            channelId: 'smp-mes-api',
            interfaceId: 'smp-i-order',
            operation: 'request',
            address: '/work-orders',
            params: { method: 'POST' },
            payload: interfaces[0]!.payload,
            assertions: [
              eq('status', '201', '접수됨'),
              eq('payload.status', 'RELEASED', '상태'),
              { left: 'durationMs', op: 'lt', right: '1000', name: '1초 안에 응답' },
            ],
            saveAs: 'order',
          },
        ],
        job: [
          'map',
          'Robot 작업으로 변환',
          3,
          1,
          { mappingId: 'smp-m-job', input: '{{order.payload}}', saveAs: 'job' },
        ],
        fork: ['fork', '동시에', 4, 1],
        robot: [
          'action',
          'Robot 작업 시작',
          5,
          0,
          { channelId: 'smp-robot-ws', interfaceId: 'smp-i-job', operation: 'send', payload: '{{job}}' },
        ],
        done: [
          'expect',
          'Robot 완료 기다리기',
          6,
          0,
          {
            channelId: 'smp-robot-ws',
            observe: 'emitted',
            where: { items: [eq('payload.event', 'DONE')] },
            timeoutMs: 5000,
            assertions: [eq('payload.goodQty', '5', '양품 수량')],
            saveAs: 'done',
          },
        ],
        plc: [
          'action',
          '라인 가동',
          5,
          2,
          { channelId: 'smp-plc-ua', operation: 'write', address: 'ns=1;s=Line1.Command', payload: 'START' },
        ],
        line: [
          'expect',
          '라인 완료 기다리기',
          6,
          2,
          {
            channelId: 'smp-plc-ua',
            observe: 'emitted',
            where: { items: [eq('payload.value', 'DONE')] },
            timeoutMs: 5000,
          },
        ],
        join: ['join', '모으기', 7, 1],
        ok: [
          'condition',
          '양품이 있나',
          8,
          1,
          { when: { items: [{ left: 'done.payload.goodQty', op: 'gt', right: '0' }] } },
        ],
        result: [
          'action',
          '실적 전송',
          9,
          0,
          {
            channelId: 'smp-erp-api',
            interfaceId: 'smp-i-result',
            operation: 'request',
            address: '/results',
            params: { method: 'POST' },
            payload: interfaces[2]!.payload,
            assertions: [eq('payload.accepted', 'true', 'ERP 접수')],
          },
        ],
        erp: [
          'expect',
          'ERP 수신 확인',
          10,
          0,
          {
            channelId: 'smp-erp-api',
            observe: 'received',
            schemaId: 'smp-s-result',
            assertions: [eq('payload.orderNo', '{{orderNo}}', '작업지시 번호 일치')],
          },
        ],
        end: ['end', '끝', 11, 0],
        bad: ['end', '양품 없음', 9, 2, { outcome: 'fail' }],
      },
      [
        'start>no',
        'no>order',
        'order>job',
        'job>fork',
        'fork>robot',
        'robot>done',
        'done>join',
        'fork>plc',
        'plc>line',
        'line>join',
        'join>ok',
        'ok:true>result',
        'result>erp',
        'erp>end',
        'ok:false>bad',
      ],
    ),
  },
  {
    id: 'smp-sc-fault',
    name: '2. 장애 복구와 대량 메시지',
    description:
      'MES가 잠시 오류를 내고 끊기는 동안 300건을 보냅니다. 재시도로 모두 도착하는지, 중복이 없는지 확인합니다.',
    graph: graph(
      {
        start: ['start', '시작', 0, 0],
        err: [
          'fault',
          'MES 오류 20회',
          1,
          0,
          { channelId: 'smp-mes-api', spec: { kind: 'error', status: '503', direction: 'in', limit: 20 } },
        ],
        cut: ['fault', 'MES 0.5초 단절', 2, 0, { channelId: 'smp-mes-api', spec: { kind: 'disconnect', ms: 500 } }],
        loop: ['loop', '300건, 동시 20', 3, 0, { kind: 'count', count: 300, concurrency: 20 }],
        send: [
          'action',
          '작업지시 전송',
          4,
          1,
          {
            channelId: 'smp-mes-api',
            operation: 'request',
            address: '/work-orders',
            params: { method: 'POST' },
            payload: '{"orderNo": "WO-{{loop.index}}", "item": "DOOR-FR", "qty": 1}',
            retry: { attempts: 15, delayMs: 100, backoff: 1.3 },
            assertions: [eq('status', '201')],
          },
        ],
        verify: [
          'verify',
          '누락·중복 확인',
          4,
          0,
          {
            fromChannelId: 'smp-mes-api',
            toChannelId: 'smp-mes-api',
            fromSide: 'sent',
            toSide: 'received',
            maxMissing: 0,
            maxDuplicates: 0,
          },
        ],
        end: ['end', '끝', 5, 0],
      },
      ['start>err', 'err>cut', 'cut>loop', 'loop:body>send', 'send>loop', 'loop:done>verify', 'verify>end'],
    ),
  },
  {
    id: 'smp-sc-factory',
    name: '3. 가상 라인과 스트림, ERP 단절',
    description:
      '설비 16대가 움직이는 가상 라인의 신호를 스트림이 처리합니다. 중간에 ERP가 2초 끊겨도 완성 실적이 모두 도착하는지 확인합니다.',
    graph: graph(
      {
        start: ['start', '시작', 0, 0],
        stream: ['pipeline', '스트림 시작', 1, 0, { pipelineId: 'smp-pl-cell', action: 'start' }],
        line: ['line', '라인 가동', 2, 0, { lineId: 'smp-ln-door', action: 'start' }],
        // The first product is done after 4.9 s. Cut while its result is on its way, it would rightly arrive twice.
        wait: ['delay', '첫 제품이 나오기 직전까지', 3, 0, { ms: 4000 }],
        cut: [
          'pipeline',
          'ERP 2초 단절',
          4,
          0,
          { pipelineId: 'smp-pl-cell', action: 'fault', targetNodeId: 'erp', spec: { kind: 'disconnect', ms: 2000 } },
        ],
        made: [
          'line',
          '모두 만들 때까지',
          5,
          0,
          {
            lineId: 'smp-ln-door',
            action: 'wait',
            timeoutMs: 120_000,
            assertions: [eq('payload.created', '40', '모두 투입'), eq('payload.failed', '0', '신호 전송 실패 없음')],
            saveAs: 'made',
          },
        ],
        drain: [
          'pipeline',
          '밀린 이벤트 처리',
          6,
          0,
          {
            pipelineId: 'smp-pl-cell',
            action: 'drain',
            assertions: [eq('payload.dead', '0', 'DLQ 없음'), eq('payload.dropped', '0', '버린 이벤트 없음')],
          },
        ],
        count: [
          'verify',
          '완성품과 ERP 실적 비교',
          7,
          0,
          {
            fromChannelId: 'smp-cell-ws',
            fromSide: 'emitted',
            fromKey: 'itemId',
            fromWhere: { items: [eq('payload.event', 'finished')] },
            toChannelId: 'smp-erp-api',
            toSide: 'received',
            toAddress: 'POST /finished',
            toKey: 'itemId',
          },
        ],
        end: ['end', '끝', 8, 0],
      },
      ['start>stream', 'stream>line', 'line>wait', 'wait>cut', 'cut>made', 'made>drain', 'drain>count', 'count>end'],
    ),
  },
  {
    id: 'smp-sc-hybrid',
    name: '4. 실제 Kafka·DB와 가상 시스템',
    description:
      '실제 Kafka와 PostgreSQL에 연결하고 ERP·MES·Robot은 InLoop가 대신합니다. 로컬 서버 실행과 실적 DB 비밀번호 입력이 필요합니다.',
    graph: graph(
      {
        start: ['start', '시작', 0, 0],
        no: ['set', '작업지시 번호', 1, 0, { values: { orderNo: 'WO-{{$now yyyyMMddHHmmssSSS}}' } }],
        table: [
          'action',
          '표 준비',
          2,
          0,
          {
            channelId: 'smp-db-pg',
            operation: 'execute',
            address:
              'CREATE TABLE IF NOT EXISTS wb_result (order_no text PRIMARY KEY, good_qty int NOT NULL, saved_at timestamptz DEFAULT now())',
          },
        ],
        order: [
          'action',
          'ERP가 작업지시 발행',
          3,
          0,
          {
            channelId: 'smp-mes-kafka',
            operation: 'produce',
            address: 'wb.mes.order',
            params: { key: '{{orderNo}}' },
            payload: '{"orderNo": "{{orderNo}}", "qty": 3}',
          },
        ],
        mes: [
          'expect',
          'MES 수신',
          4,
          0,
          {
            channelId: 'smp-mes-kafka',
            observe: 'received',
            address: 'wb.mes.order',
            assertions: [eq('payload.orderNo', '{{orderNo}}')],
          },
        ],
        robot: [
          'expect',
          'Robot이 작업 수신',
          5,
          0,
          { channelId: 'smp-robot-kafka', observe: 'received', address: 'wb.robot.job' },
        ],
        result: [
          'expect',
          'Robot 실적',
          6,
          0,
          {
            channelId: 'smp-robot-kafka',
            observe: 'emitted',
            address: 'wb.robot.result',
            assertions: [eq('payload.result', 'OK')],
            saveAs: 'result',
          },
        ],
        save: [
          'action',
          '실적 저장',
          7,
          0,
          {
            channelId: 'smp-db-pg',
            operation: 'execute',
            address: 'INSERT INTO wb_result (order_no, good_qty) VALUES ($1, $2)',
            payload: '["{{orderNo}}", {{result.payload.goodQty}}]',
            assertions: [eq('payload.rowCount', '1')],
          },
        ],
        check: [
          'action',
          'DB 저장 결과 확인',
          8,
          0,
          {
            channelId: 'smp-db-pg',
            operation: 'query',
            address: 'SELECT good_qty FROM wb_result WHERE order_no = $1',
            payload: '["{{orderNo}}"]',
            poll: { intervalMs: 200, timeoutMs: 5000 },
            assertions: [eq('payload.rows.0.good_qty', '3', '저장된 수량')],
          },
        ],
        end: ['end', '끝', 9, 0],
      },
      [
        'start>no',
        'no>table',
        'table>order',
        'order>mes',
        'mes>robot',
        'robot>result',
        'result>save',
        'save>check',
        'check>end',
      ],
    ),
  },
].map((s) => Scenario.parse(s));

/** In the order the references need. */
const SAMPLE: [EntityKind, EntityOf<EntityKind>[]][] = [
  ['systems', systems],
  ['schemas', schemas],
  ['channels', channels],
  ['mappings', mappings],
  ['interfaces', interfaces],
  ['environments', environments],
  ['workflows', workflows],
  ['pipelines', pipelines],
  ['lines', lines],
  ['loadTests', loadTests],
  ['scenarios', scenarios],
];

/** Names and descriptions follow the language of the app. IDs, addresses and messages are the same in both. */
export function sample(language: Language): typeof SAMPLE {
  const say = (v: unknown): unknown => {
    if (typeof v === 'string') return SAMPLE_EN[v] ?? v;
    if (Array.isArray(v)) return v.map(say);
    if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, say(x)]));
    return v;
  };
  return language === 'ko' ? SAMPLE : (say(SAMPLE) as typeof SAMPLE);
}
