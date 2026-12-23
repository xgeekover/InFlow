import { Admin, Consumer, Producer, stringSerializers } from '@platformatic/kafka';
import pg from 'pg';
import { HOST, PW } from './worker-pool.ts';

export const BROKERS = [`${HOST}:9092`];
const run = Date.now().toString(36);
let n = 0;
/** A name nobody else uses, for topics and tables. */
export const fresh = (name: string) => `t_${run}_${process.pid}_${name}_${++n}`;

export async function topic(name: string, partitions = 3): Promise<string> {
  const admin = new Admin({ clientId: 'test', bootstrapBrokers: BROKERS });
  const topicName = fresh(name);
  try {
    await admin.createTopics({ topics: [topicName], partitions, replicas: 1 });
  } finally {
    await admin.close();
  }
  return topicName;
}
export async function produce(topicName: string, values: unknown[], batch = 1000) {
  const producer = new Producer({
    clientId: 'test',
    bootstrapBrokers: BROKERS,
    serializers: stringSerializers,
    // A topic made a moment ago may not have a leader yet.
    retries: 20,
    retryDelay: 200,
  });
  try {
    for (let i = 0; i < values.length; i += batch)
      await producer.send({
        messages: values
          .slice(i, i + batch)
          .map((v, k) => ({ topic: topicName, key: `${i + k}`, value: JSON.stringify(v) })),
      });
  } finally {
    await producer.close();
  }
}
/** Everything in a topic, read until nothing more comes. */
export async function consume(topicName: string, atLeast: number, timeoutMs = 20_000) {
  const consumer = new Consumer({ clientId: 'test', groupId: fresh('g'), bootstrapBrokers: BROKERS });
  const stream = await consumer.consume({ topics: [topicName], mode: 'earliest', autocommit: true });
  const out: { key: string; value: Record<string, unknown>; partition: number }[] = [];
  let last = Date.now();
  stream.on('data', (m) => {
    last = Date.now();
    out.push({ key: String(m.key ?? ''), value: JSON.parse(String(m.value)), partition: m.partition });
  });
  const until = Date.now() + timeoutMs;
  while (Date.now() < until && !(out.length >= atLeast && Date.now() - last > 700))
    await new Promise((r) => setTimeout(r, 50));
  await consumer.close(true);
  return out;
}

export async function postgres() {
  const client = new pg.Client({ host: HOST, user: 'postgres', password: PW, database: 'flowcraft' });
  await client.connect();
  return client;
}
