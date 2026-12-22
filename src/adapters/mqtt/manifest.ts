import type { AdapterManifest, Config, FieldDef } from '../../core/port.ts';
import { CONNECT_TIMEOUT, field, TLS_FIELDS } from '../fields.ts';

const FIELDS: FieldDef[] = [
  field('url', 'Broker URL', 'Broker URL', 'string', { required: true, default: 'mqtt://127.0.0.1:1883' }),
  field('version', 'MQTT 버전', 'MQTT version', 'select', { default: '5', options: ['5', '3.1.1'] }),
  field('clientId', 'Client ID', 'Client ID'),
  field('username', '사용자', 'User'),
  field('password', '비밀번호', 'Password', 'secret'),
  field('subscribe', '구독 topic (줄마다 하나)', 'Subscribe topics (one per line)', 'text', {
    placeholder: 'factory/+/status',
  }),
  field('qos', '구독 QoS', 'Subscribe QoS', 'select', { default: '1', options: ['0', '1', '2'] }),
  CONNECT_TIMEOUT,
  ...TLS_FIELDS.slice(1),
];

export const mqttManifest: AdapterManifest = {
  protocol: 'mqtt',
  label: 'MQTT',
  simulator: 'client',
  sharedMedium: true,
  // User properties exist from MQTT 5. On 3.1.1 the correlation ID has to be in the payload.
  headers: true,
  headersExcept: { key: 'version', value: '3.1.1' },
  source: {
    kind: 'push',
    partitions: false,
    listens: false,
    connects: true,
    waits: true,
    paces: true,
    addressKey: 'subscribe',
  },
  payload: 'bytes',
  reply: 'send',
  systemOperation: 'publish',
  clientFields: FIELDS,
  simulatorFields: FIELDS.flatMap((f) =>
    f.key === 'subscribe'
      ? [
          {
            ...f,
            label: { ko: '가상 시스템이 구독할 topic (줄마다 하나)', en: 'Topics the simulated system subscribes to' },
          },
          field('peerSubscribe', '시험 쪽이 관찰할 topic (줄마다 하나)', 'Topics the test observes', 'text', {
            placeholder: 'factory/line1/result',
          }),
        ]
      : [f],
  ),
  operations: [
    {
      name: 'publish',
      label: { ko: '발행', en: 'Publish' },
      actors: ['peer', 'system'],
      hasPayload: true,
      addressLabel: { ko: 'Topic', en: 'Topic' },
      addressPlaceholder: 'factory/line1/command',
      params: [
        field('qos', 'QoS', 'QoS', 'select', { default: '1', options: ['0', '1', '2'] }),
        field('retain', 'Retain', 'Retain', 'boolean', { default: false }),
      ],
    },
  ],
};

/** Same broker, but the other end of the conversation: its own topics and its own client ID. */
export const mqttPeer = (c: Config): Config => ({ ...c, subscribe: c.peerSubscribe ?? null, clientId: null });
