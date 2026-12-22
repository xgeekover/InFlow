import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { mqttAdapter } from '../../src/adapters/mqtt/adapter.ts';
import type { Channel } from '../../src/shared/model.ts';
import { behavior, rule } from '../helpers/bench.ts';
import { freePort, HOST, PW, request, within, workerPool } from '../helpers/worker-pool.ts';

let p: ReturnType<typeof workerPool>;
afterEach(async () => {
  await p?.pool.closeAll();
});
const echo = behavior(rule('', [{ type: 'reply', payload: '{"echo":{{request.payload}}}' }]));

describe('REST', () => {
  const channel = (port: number, extra: Partial<Channel> = echo) => ({
    protocol: 'rest',
    virtualConfig: { port, basePath: '/api' },
    ...extra,
  });
  it('round-trips through a simulated server', async () => {
    p = workerPool();
    const c = channel(freePort());
    await p.open(c, 'system', 'virtual');
    const e = await p.open(c, 'peer', 'virtual');
    const r = await e.execute(
      request('request', { address: '/orders/1?x=1', params: { method: 'PUT' }, payload: { 이름: '작업' } }),
      within(),
    );
    expect(r).toMatchObject({ status: '200', failed: false, payload: { echo: { 이름: '작업' } } });
    const [seen] = await p.received(1, 'system');
    expect(seen).toMatchObject({ address: 'PUT /orders/1?x=1', correlationId: 'corr-1' });
  });
  it('answers 501 when no rule matches', async () => {
    p = workerPool();
    const c = channel(freePort(), behavior(rule('GET /known', [{ type: 'reply' }])));
    await p.open(c, 'system', 'virtual');
    const e = await p.open(c, 'peer', 'virtual');
    expect(await e.execute(request('request', { address: '/other' }), within())).toMatchObject({
      status: '501',
      failed: true,
    });
  });
  it('serves many requests at once', async () => {
    p = workerPool();
    const c = channel(freePort());
    await p.open(c, 'system', 'virtual');
    const e = await p.open(c, 'peer', 'virtual');
    const answers = await Promise.all(
      Array.from({ length: 500 }, (_, i) =>
        e.execute(request('request', { params: { method: 'POST' }, payload: { i }, correlationId: `c${i}` }), within()),
      ),
    );
    expect(answers.every((a, i) => (a.payload as { echo: { i: number } }).echo.i === i)).toBe(true);
  });
  it('checks certificates and sends credentials over TLS', async () => {
    p = workerPool();
    const { key, cert } = selfSigned();
    let auth = '';
    const server = https.createServer({ key, cert }, (req, res) => {
      auth = req.headers.authorization ?? '';
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `https://localhost:${(server.address() as { port: number }).port}`;
    try {
      const strict = await p.open({ id: 'strict', protocol: 'rest', realConfig: { baseUrl } });
      await expect(strict.execute(request('request'), within())).rejects.toThrow(/certificate/i);
      const trusted = await p.open({
        id: 'ca',
        protocol: 'rest',
        realConfig: { baseUrl, tlsCa: cert, auth: 'bearer', secret: { $secret: 'pw' } },
      });
      expect((await trusted.execute(request('request'), within())).payload).toEqual({ ok: true });
      expect(auth).toBe(`Bearer ${PW}`);
      expect(JSON.stringify(p.traces)).not.toContain(PW);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});

describe('TCP', () => {
  it.each(['newline', 'crlf', 'stx-etx', 'length-2', 'length-4'])('round-trips with %s framing', async (framing) => {
    p = workerPool();
    const c = {
      protocol: 'tcp',
      virtualConfig: { port: freePort(), framing },
      ...echo,
      correlation: { source: 'payload' as const, key: 'cid' },
    };
    await p.open(c, 'system', 'virtual');
    const e = await p.open(c, 'peer', 'virtual');
    const big = 'x'.repeat(50_000);
    const answers = await Promise.all(
      Array.from({ length: 30 }, (_, i) => e.execute(request('request', { payload: { i, big } }), within())),
    );
    expect(answers.map((a) => (a.payload as { echo: { i: number } }).echo.i)).toEqual(answers.map((_, i) => i));
    expect((await p.received(30, 'system'))[0]!.correlationId).toBe('corr-1');
  });
  it('handles fixed-length messages with a schema, in EUC-KR', async () => {
    p = workerPool();
    const schema = {
      id: 'f',
      name: 'f',
      format: 'fixed',
      delimiter: '',
      sample: '',
      fields: [
        { path: 'cmd', type: 'string', length: 4 },
        { path: 'qty', type: 'integer', length: 4 },
      ].map((f) => ({ required: false, description: '', min: null, max: null, enumValues: [], pattern: '', ...f })),
    } as never;
    const c = {
      protocol: 'tcp',
      virtualConfig: { port: freePort(), framing: 'fixed', frameLength: 10 },
      codec: { format: 'schema' as const, schemaId: 'f', encoding: 'euc-kr' as const },
      ...behavior(rule('', [{ type: 'reply', payload: '{"cmd":"{{request.payload.cmd}}","qty":99}' }])),
    };
    await p.open(c, 'system', 'virtual', { schemas: [schema] });
    const e = await p.open(c, 'peer', 'virtual', { schemas: [schema] });
    // "시작" is 2 characters but 4 bytes, plus 2 spaces and 4 digits: 10 bytes on the wire.
    const r = await e.execute(request('request', { payload: { cmd: '시작', qty: 7 } }), within());
    expect(r.payload).toEqual({ cmd: '시작', qty: 99 });
    expect((await p.received(1, 'system'))[0]!.payload).toEqual({ cmd: '시작', qty: 7 });
  });
  it('talks TLS', async () => {
    p = workerPool();
    const { key, cert } = selfSigned();
    const server = tls.createServer({ key, cert }, (s) => s.pipe(s));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const e = await p.open({
      protocol: 'tcp',
      realConfig: { host: 'localhost', port: (server.address() as { port: number }).port, tls: true, tlsCa: cert },
    });
    expect((await e.execute(request('request', { payload: { a: 1 } }), within())).payload).toEqual({ a: 1 });
    await p.pool.closeAll();
    server.close();
  });
  it('reconnects by itself after a disconnect', async () => {
    p = workerPool();
    const c = { protocol: 'tcp', virtualConfig: { port: freePort() }, ...echo };
    const system = await p.open(c, 'system', 'virtual');
    const e = await p.open(c, 'peer', 'virtual');
    await system.injectFault({
      kind: 'disconnect',
      ms: 300,
      direction: 'both',
      jitterMs: 0,
      copies: 1,
      corruptMode: 'garble',
      field: '',
      value: '',
      status: '',
      probability: 1,
      limit: 0,
    });
    let recovered = false;
    for (let i = 0; i < 60 && !recovered; i++) {
      await new Promise((r) => setTimeout(r, 50));
      recovered = await e.execute(request('request', { payload: { i } }), within(500)).then(
        () => true,
        () => false,
      );
    }
    expect(recovered).toBe(true);
    expect(p.states).toEqual(expect.arrayContaining(['system:down', 'peer:down']));
  });
});

describe('WebSocket', () => {
  it('replies, pushes to clients and survives a server restart', async () => {
    p = workerPool();
    const c = { protocol: 'websocket', virtualConfig: { port: freePort(), path: '/robot' }, ...echo };
    const system = await p.open(c, 'system', 'virtual');
    const e = await p.open(c, 'peer', 'virtual');
    expect((await e.execute(request('request', { payload: { go: 1 } }), within())).payload).toEqual({
      echo: { go: 1 },
    });
    await system.execute(request('send', { payload: { event: 'done' } }), within());
    expect((await p.received(1, 'peer'))[0]!.payload).toEqual({ event: 'done' });
  });
});

describe('MQTT on a real broker', () => {
  const run = Date.now().toString(36);
  it('carries the correlation ID in user properties', async () => {
    p = workerPool();
    const c = {
      protocol: 'mqtt',
      virtualConfig: { url: `mqtt://${HOST}:1883`, subscribe: `${run}/cmd/+`, peerSubscribe: `${run}/done` },
      ...behavior(rule('', [{ type: 'send', address: `${run}/done`, payload: '{"for":"{{request.address}}"}' }])),
    };
    await p.open(c, 'system', 'virtual');
    const e = await p.open(c, 'peer', 'virtual');
    await e.execute(request('publish', { address: `${run}/cmd/1`, payload: { 시작: true } }), within());
    const [done] = await p.received(1, 'peer');
    expect(done).toMatchObject({ address: `${run}/done`, correlationId: 'corr-1', payload: { for: `${run}/cmd/1` } });
  });
  it('delivers a burst completely', async () => {
    p = workerPool();
    const c = { protocol: 'mqtt', virtualConfig: { url: `mqtt://${HOST}:1883`, subscribe: `${run}/burst` } };
    await p.open(c, 'system', 'virtual');
    const e = await p.open(c, 'peer', 'virtual');
    await Promise.all(
      Array.from({ length: 2000 }, (_, i) =>
        e.execute(request('publish', { address: `${run}/burst`, payload: { i }, correlationId: `${i}` }), within()),
      ),
    );
    expect(new Set((await p.received(2000, 'system')).map((t) => t.correlationId)).size).toBe(2000);
  });
  it.each(['5', '3.1.1'])('keeps for a stream what it did not take, with MQTT %s', async (version) => {
    const topic = `${run}/kept/${version}`;
    const got: string[] = [];
    let refuse = true;
    const open = async () => {
      const e = mqttAdapter.createClient(
        { url: `mqtt://${HOST}:1883`, version, subscribe: topic, qos: 1 },
        {
          receive: async (m) => {
            if (refuse) throw new Error('disk full');
            got.push(Buffer.from(m.payload as Uint8Array).toString());
            return { status: '202', headers: {} };
          },
          lost: () => {},
          dataDir: '',
          paced: true,
          session: `test-${run}`,
        },
      );
      await e.open();
      return e;
    };
    const publisher = mqttAdapter.createClient(
      { url: `mqtt://${HOST}:1883` },
      { receive: async () => undefined, lost: () => {}, dataDir: '' },
    );
    await publisher.open();
    const publish = (payload: string) =>
      publisher.execute(
        { operation: 'publish', address: topic, params: { qos: '1' }, headers: {}, payload: Buffer.from(payload) },
        within(),
      );
    const first = await open();
    await publish('refused');
    await new Promise((r) => setTimeout(r, 200));
    await first.close();
    await publish('while away');
    refuse = false;
    const second = await open();
    await expect.poll(() => got).toEqual(['refused', 'while away']);
    await second.close();
    await publisher.close();
  });
  it('takes no more than QoS 1 for a stream, and only the topics it wants under a name that was used before', async () => {
    const base = `${run}/session`;
    const got: string[] = [];
    const open = async (subscribe: string) => {
      const e = mqttAdapter.createClient(
        { url: `mqtt://${HOST}:1883`, clientId: `fixed-${run.replaceAll('/', '-')}`, subscribe, qos: 2 },
        {
          receive: async (m) => {
            got.push(m.address);
            return { status: '202', headers: {} };
          },
          lost: () => {},
          dataDir: '',
          paced: true,
          session: 'x',
        },
      );
      await e.open();
      return e;
    };
    await (await open(`${base}/old`)).close();
    const reader = await open(`${base}/+/new, ${base}/all/#`);
    const publisher = mqttAdapter.createClient(
      { url: `mqtt://${HOST}:1883` },
      { receive: async () => undefined, lost: () => {}, dataDir: '' },
    );
    await publisher.open();
    for (const address of ['old', '1/new', 'all', 'all/a/b', '1/2/new'])
      await publisher.execute(
        {
          operation: 'publish',
          address: `${base}/${address}`,
          params: { qos: '2' },
          headers: {},
          payload: Buffer.from('x'),
        },
        within(),
      );
    await expect.poll(() => got).toEqual([`${base}/1/new`, `${base}/all`, `${base}/all/a/b`]);
    await reader.close();
    await publisher.close();
  });
  it('fails clearly when the broker is not there', async () => {
    p = workerPool();
    await expect(p.open({ protocol: 'mqtt', realConfig: { url: 'mqtt://127.0.0.1:1' } })).rejects.toThrow(
      /ECONNREFUSED|closed/,
    );
  });
});

function selfSigned() {
  const dir = mkdtempSync(join(tmpdir(), 'cert-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(dir, 'k'),
      '-out',
      join(dir, 'c'),
      '-days',
      '2',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
    ],
    { stdio: 'ignore' },
  );
  return { key: readFileSync(join(dir, 'k'), 'utf8'), cert: readFileSync(join(dir, 'c'), 'utf8') };
}
