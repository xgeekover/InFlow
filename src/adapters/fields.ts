import type { FieldDef } from '../core/port.ts';

export const field = (
  key: string,
  ko: string,
  en: string,
  type: FieldDef['type'] = 'string',
  extra: Partial<FieldDef> = {},
): FieldDef => ({ key, label: { ko, en }, type, ...extra });

export const HOST = field('host', '주소', 'Host', 'string', { required: true, default: '127.0.0.1' });
export const BIND_HOST = field('host', '여는 주소', 'Listen address', 'string', {
  required: true,
  default: '127.0.0.1',
});
export const PORT = (value: number) =>
  field('port', '포트', 'Port', 'number', { required: true, default: value, min: 1, max: 65535 });
export const CONNECT_TIMEOUT = field('connectTimeoutMs', '접속 제한시간(ms)', 'Connect timeout (ms)', 'number', {
  default: 5000,
  min: 100,
  max: 120000,
});
export const TLS_FIELDS: FieldDef[] = [
  field('tls', 'TLS 사용', 'Use TLS', 'boolean', { default: false }),
  field('tlsVerify', '인증서 검증', 'Verify certificate', 'boolean', { default: true }),
  field('tlsCa', 'CA 인증서(PEM)', 'CA certificate (PEM)', 'text'),
];

export function tlsOptions(config: Record<string, unknown>) {
  return {
    rejectUnauthorized: config.tlsVerify !== false,
    ...(config.tlsCa ? { ca: String(config.tlsCa) } : {}),
  };
}

/** Comma or newline separated list. */
export function listOf(value: unknown): string[] {
  return String(value ?? '')
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}
