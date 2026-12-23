import type { AdapterManifest, Config, FieldDef } from '../../core/port.ts';
import { CONNECT_TIMEOUT, field, TLS_FIELDS } from '../fields.ts';

const FIELDS: FieldDef[] = [
  field('brokers', 'Broker 주소 (쉼표로 구분)', 'Brokers (comma separated)', 'string', {
    required: true,
    default: '127.0.0.1:9092',
  }),
  field('subscribe', '관찰할 topic (줄마다 하나)', 'Topics to observe (one per line)', 'text', {
    placeholder: 'mes.order.result',
  }),
  field('groupId', 'Consumer group (비우면 매번 새로)', 'Consumer group (empty: new each time)'),
  field('createTopics', '없는 topic 만들기', 'Create missing topics', 'boolean', { default: false }),
  field('partitions', '만들 때 partition 수', 'Partitions when creating', 'number', { default: 3, min: 1, max: 1000 }),
  field('acks', 'Acks', 'Acks', 'select', { default: 'all', options: ['all', '1', '0'] }),
  field('compression', '압축', 'Compression', 'select', {
    default: 'none',
    options: ['none', 'gzip', 'snappy', 'lz4', 'zstd'],
  }),
  field('sasl', 'SASL', 'SASL', 'select', {
    default: 'none',
    options: ['none', 'PLAIN', 'SCRAM-SHA-256', 'SCRAM-SHA-512'],
  }),
  field('username', '사용자', 'User'),
  field('password', '비밀번호', 'Password', 'secret'),
  CONNECT_TIMEOUT,
  ...TLS_FIELDS,
];

export const kafkaManifest: AdapterManifest = {
  protocol: 'kafka',
  label: 'Apache Kafka',
  simulator: 'client',
  sharedMedium: true,
  headers: true,
  source: {
    kind: 'log',
    partitions: true,
    listens: false,
    connects: true,
    waits: true,
    addressKey: 'subscribe',
  },
  payload: 'bytes',
  reply: 'send',
  systemOperation: 'produce',
  clientFields: FIELDS,
  simulatorFields: FIELDS.flatMap((f) =>
    f.key === 'subscribe'
      ? [
          {
            ...f,
            label: { ko: '가상 시스템이 구독할 topic (줄마다 하나)', en: 'Topics the simulated system subscribes to' },
          },
          field('peerSubscribe', '시험 쪽이 관찰할 topic (줄마다 하나)', 'Topics the test observes', 'text', {
            placeholder: 'mes.order.result',
          }),
        ]
      : [f],
  ),
  operations: [
    {
      name: 'produce',
      label: { ko: '발행 (Produce)', en: 'Produce' },
      actors: ['peer', 'system'],
      hasPayload: true,
      addressLabel: { ko: 'Topic', en: 'Topic' },
      addressPlaceholder: 'mes.order.request',
      params: [
        field('key', 'Key', 'Key'),
        field('partition', 'Partition (비우면 자동)', 'Partition (empty: automatic)', 'number', { min: 0 }),
      ],
    },
  ],
};

/** Same cluster, but the other end: its own topics and its own consumer group. */
export const kafkaPeer = (c: Config): Config => ({ ...c, subscribe: c.peerSubscribe ?? null, groupId: null });
