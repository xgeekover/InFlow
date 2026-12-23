import type { AdapterManifest, Config, FieldDef } from '../../core/port.ts';
import { BIND_HOST, CONNECT_TIMEOUT, field, HOST, PORT, TLS_FIELDS } from '../fields.ts';

const FRAMING: FieldDef[] = [
  field('framing', '메시지 구분', 'Framing', 'select', {
    default: 'newline',
    options: ['newline', 'crlf', 'stx-etx', 'length-2', 'length-4', 'fixed', 'none'],
  }),
  field('frameLength', '고정 길이(byte)', 'Fixed length (bytes)', 'number', { default: 0, min: 0, max: 10_000_000 }),
];

export const tcpManifest: AdapterManifest = {
  protocol: 'tcp',
  label: 'TCP Socket',
  simulator: 'server',
  sharedMedium: false,
  headers: false,
  source: {
    kind: 'push',
    partitions: false,
    listens: true,
    connects: true,
    waits: true,
    paces: true,
  },
  payload: 'bytes',
  reply: 'send',
  systemOperation: 'send',
  clientFields: [HOST, PORT(15000), ...FRAMING, CONNECT_TIMEOUT, ...TLS_FIELDS],
  simulatorFields: [BIND_HOST, PORT(15000), ...FRAMING],
  operations: [
    {
      name: 'request',
      label: { ko: '보내고 응답 받기', en: 'Send and wait for a reply' },
      actors: ['peer'],
      params: [],
      hasPayload: true,
    },
    { name: 'send', label: { ko: '보내기', en: 'Send' }, actors: ['peer', 'system'], params: [], hasPayload: true },
  ],
};

export const tcpPeer = (c: Config): Config => ({
  host: c.host === '0.0.0.0' ? '127.0.0.1' : (c.host ?? null),
  port: c.port ?? null,
  framing: c.framing ?? null,
  frameLength: c.frameLength ?? null,
  connectTimeoutMs: 5000,
  tls: false,
});
