import type { AdapterManifest, Config } from '../../core/port.ts';
import { BIND_HOST, field, PORT } from '../fields.ts';

export const restManifest: AdapterManifest = {
  protocol: 'rest',
  label: 'REST API',
  simulator: 'server',
  sharedMedium: false,
  headers: true,
  source: {
    kind: 'push',
    partitions: false,
    listens: true,
    connects: false,
    waits: true,
  },
  payload: 'bytes',
  reply: 'return',
  systemOperation: 'reply',
  clientFields: [
    field('baseUrl', '기본 URL', 'Base URL', 'string', { required: true, placeholder: 'http://mes.local:8080/api' }),
    field('auth', '인증', 'Authentication', 'select', {
      default: 'none',
      options: ['none', 'basic', 'bearer', 'header'],
    }),
    field('username', '사용자 / 헤더 이름', 'User / header name'),
    field('secret', '비밀번호 / 토큰', 'Password / token', 'secret'),
    field('tlsVerify', '인증서 검증', 'Verify certificate', 'boolean', { default: true }),
    field('tlsCa', 'CA 인증서(PEM)', 'CA certificate (PEM)', 'text'),
    field('connections', '최대 동시 연결', 'Max connections', 'number', { default: 64, min: 1, max: 1024 }),
  ],
  simulatorFields: [BIND_HOST, PORT(18080), field('basePath', '기본 경로', 'Base path', 'string', { default: '' })],
  operations: [
    {
      name: 'request',
      label: { ko: 'HTTP 요청', en: 'HTTP request' },
      actors: ['peer'],
      hasPayload: true,
      addressLabel: { ko: '경로', en: 'Path' },
      addressPlaceholder: '/orders/{{orderNo}}',
      params: [
        field('method', '메서드', 'Method', 'select', {
          default: 'GET',
          options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'],
        }),
      ],
    },
  ],
};

export const restPeer = (c: Config): Config => ({
  baseUrl: `http://${c.host === '0.0.0.0' ? '127.0.0.1' : c.host}:${c.port}${String(c.basePath ?? '').replace(/\/+$/, '')}`,
  auth: 'none',
  connections: 64,
});
