import type { AdapterManifest, Config } from '../../core/port.ts';
import { BIND_HOST, CONNECT_TIMEOUT, field, PORT } from '../fields.ts';

export const websocketManifest: AdapterManifest = {
  protocol: 'websocket',
  label: 'WebSocket',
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
  clientFields: [
    field('url', 'URL', 'URL', 'string', { required: true, placeholder: 'ws://robot.local:9001/events' }),
    field('token', 'Bearer 토큰', 'Bearer token', 'secret'),
    field('subprotocol', 'Subprotocol', 'Subprotocol'),
    field('tlsVerify', '인증서 검증', 'Verify certificate', 'boolean', { default: true }),
    field('tlsCa', 'CA 인증서(PEM)', 'CA certificate (PEM)', 'text'),
    CONNECT_TIMEOUT,
  ],
  simulatorFields: [BIND_HOST, PORT(18090), field('path', '경로', 'Path', 'string', { default: '/' })],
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

export const websocketPeer = (c: Config): Config => ({
  url: `ws://${c.host === '0.0.0.0' ? '127.0.0.1' : c.host}:${c.port}${c.path || '/'}`,
  connectTimeoutMs: 5000,
});
