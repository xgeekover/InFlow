import type { AdapterManifest, FieldDef } from '../../core/port.ts';
import { CONNECT_TIMEOUT, field, HOST, PORT, TLS_FIELDS } from '../fields.ts';

const POOL = field('poolSize', '최대 연결 수', 'Pool size', 'number', { default: 8, min: 1, max: 100 });

function dbManifest(
  protocol: string,
  label: string,
  port: number,
  fields: FieldDef[],
  bindHint: string,
): AdapterManifest {
  return {
    protocol,
    label,
    simulator: 'none',
    sharedMedium: false,
    headers: false,
    payload: 'native',
    source: {
      kind: 'poll',
      partitions: false,
      listens: false,
      connects: true,
      waits: true,
      named: bindHint.includes('{'),
    },
    reply: 'send',
    systemOperation: '',
    clientFields: [
      HOST,
      PORT(port),
      ...fields,
      field('user', '사용자', 'User', 'string', { required: true }),
      field('password', '비밀번호', 'Password', 'secret'),
      POOL,
      CONNECT_TIMEOUT,
    ],
    simulatorFields: [],
    operations: [
      {
        name: 'query',
        label: { ko: '조회 (SELECT)', en: 'Query (SELECT)' },
        actors: ['peer'],
        hasPayload: true,
        addressLabel: { ko: `SQL · 값은 payload에 (${bindHint})`, en: `SQL · values go in the payload (${bindHint})` },
        params: [field('maxRows', '최대 행 수', 'Max rows', 'number', { default: 1000, min: 1, max: 100000 })],
      },
      {
        name: 'execute',
        label: { ko: '실행 (INSERT/UPDATE/DELETE/DDL)', en: 'Execute (INSERT/UPDATE/DELETE/DDL)' },
        actors: ['peer'],
        hasPayload: true,
        addressLabel: { ko: `SQL · 값은 payload에 (${bindHint})`, en: `SQL · values go in the payload (${bindHint})` },
        params: [],
      },
    ],
  };
}

const database = (value: string) =>
  field('database', '데이터베이스', 'Database', 'string', { required: true, default: value });

export const postgresManifest = dbManifest(
  'postgresql',
  'PostgreSQL',
  5432,
  [database('postgres'), ...TLS_FIELDS],
  '$1, $2 ↔ [..]',
);
export const mariadbManifest = dbManifest('mariadb', 'MariaDB', 3306, [database('test'), ...TLS_FIELDS], '? ↔ [..]');
export const mssqlManifest = dbManifest(
  'mssql',
  'MS SQL Server',
  1433,
  [
    database('master'),
    field('encrypt', '암호화 연결', 'Encrypt', 'boolean', { default: true }),
    field('tlsVerify', '인증서 검증', 'Verify certificate', 'boolean', { default: true }),
  ],
  '@name ↔ {name: ..}',
);
export const oracleManifest = dbManifest(
  'oracle',
  'Oracle',
  1521,
  [field('service', '서비스 이름', 'Service name', 'string', { required: true, default: 'FREEPDB1' })],
  ':name ↔ {name: ..}',
);
