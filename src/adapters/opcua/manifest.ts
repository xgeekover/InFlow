import type { AdapterManifest, Config } from '../../core/port.ts';
import { BIND_HOST, CONNECT_TIMEOUT, field, PORT } from '../fields.ts';

const DATA_TYPES = [
  'Boolean',
  'Byte',
  'Int16',
  'UInt16',
  'Int32',
  'UInt32',
  'Int64',
  'UInt64',
  'Float',
  'Double',
  'String',
  'DateTime',
];

export const opcuaManifest: AdapterManifest = {
  protocol: 'opcua',
  label: 'OPC UA',
  simulator: 'server',
  sharedMedium: false,
  headers: false,
  source: {
    kind: 'push',
    partitions: false,
    listens: false,
    connects: true,
    waits: false,
    addressKey: 'monitor',
  },
  payload: 'native',
  reply: 'send',
  systemOperation: 'set',
  clientFields: [
    field('url', 'Endpoint URL', 'Endpoint URL', 'string', { required: true, placeholder: 'opc.tcp://plc.local:4840' }),
    field('securityMode', '보안 모드', 'Security mode', 'select', {
      default: 'None',
      options: ['None', 'Sign', 'SignAndEncrypt'],
    }),
    field('securityPolicy', '보안 정책', 'Security policy', 'select', {
      default: 'None',
      options: ['None', 'Basic256Sha256', 'Aes128_Sha256_RsaOaep', 'Aes256_Sha256_RsaPss'],
    }),
    field('trustUnknown', '처음 보는 서버 인증서 허용', 'Accept unknown server certificates', 'boolean', {
      default: false,
    }),
    field('user', '사용자 (비우면 익명)', 'User (empty: anonymous)'),
    field('password', '비밀번호', 'Password', 'secret'),
    field('monitor', '감시할 node (줄마다 하나)', 'Nodes to monitor (one per line)', 'text', {
      placeholder: 'ns=1;s=PLC1.State',
    }),
    field('samplingMs', '감시 주기(ms)', 'Sampling interval (ms)', 'number', { default: 100, min: 10, max: 60000 }),
    CONNECT_TIMEOUT,
  ],
  simulatorFields: [
    BIND_HOST,
    PORT(48400),
    field('path', '경로', 'Path', 'string', { default: '/UA/FlowCraft' }),
    field('nodes', 'Node 목록 (NodeId | 형식 | 처음 값)', 'Nodes (NodeId | type | initial value)', 'text', {
      required: true,
      default: 'ns=1;s=PLC1.State | String | IDLE',
      placeholder: 'ns=1;s=PLC1.Speed | Double | 0',
    }),
    field('peerMonitor', '시험 쪽이 감시할 node (줄마다 하나)', 'Nodes the test monitors', 'text', {
      placeholder: 'ns=1;s=PLC1.State',
    }),
    field('samplingMs', '감시 주기(ms)', 'Sampling interval (ms)', 'number', { default: 100, min: 10, max: 60000 }),
  ],
  operations: [
    {
      name: 'read',
      label: { ko: '값 읽기', en: 'Read' },
      actors: ['peer'],
      params: [],
      hasPayload: false,
      addressLabel: { ko: 'NodeId', en: 'NodeId' },
      addressPlaceholder: 'ns=1;s=PLC1.State',
    },
    {
      name: 'write',
      label: { ko: '값 쓰기', en: 'Write' },
      actors: ['peer'],
      params: [
        field('dataType', '형식 (비우면 서버에서 확인)', 'Type (empty: ask the server)', 'select', {
          options: DATA_TYPES,
        }),
      ],
      hasPayload: true,
      addressLabel: { ko: 'NodeId', en: 'NodeId' },
      addressPlaceholder: 'ns=1;s=PLC1.Command',
    },
    {
      name: 'call',
      label: { ko: 'Method 호출', en: 'Call a method' },
      actors: ['peer'],
      params: [field('objectId', 'Object NodeId', 'Object NodeId', 'string', { required: true })],
      hasPayload: true,
      addressLabel: {
        ko: 'Method NodeId · 인자는 payload에 배열로',
        en: 'Method NodeId · arguments as a JSON array in the payload',
      },
    },
    {
      name: 'set',
      label: { ko: '값 바꾸기 (설비 역할)', en: 'Change a value (as the device)' },
      actors: ['system'],
      params: [],
      hasPayload: true,
      addressLabel: { ko: 'NodeId', en: 'NodeId' },
      addressPlaceholder: 'ns=1;s=PLC1.State',
    },
  ],
};

export const opcuaPeer = (c: Config): Config => ({
  url: `opc.tcp://${c.host === '0.0.0.0' ? '127.0.0.1' : c.host}:${c.port}${c.path ?? ''}`,
  securityMode: 'None',
  securityPolicy: 'None',
  trustUnknown: true,
  monitor: c.peerMonitor ?? null,
  samplingMs: c.samplingMs ?? 100,
  connectTimeoutMs: 5000,
});
