import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { MANIFESTS } from '../../src/adapters/registry.ts';
import { Channel, type ConfigRecord } from '../../src/shared/model.ts';
import { behavior, rule } from '../helpers/bench.ts';
import { startControlPlane } from '../helpers/control-plane.ts';
import { chain } from '../helpers/graph.ts';
import { freePort, HOST, request, within, workerPool } from '../helpers/worker-pool.ts';

/** What hostile, slow or broken systems do to the app. */
let p: ReturnType<typeof workerPool> | null = null;
let w: Awaited<ReturnType<typeof startControlPlane>> | null = null;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
  await p?.pool.closeAll();
  await w?.stop();
  p = null;
  w = null;
});

/** A TCP server that answers each line after the delay the line asks for. */
async function slowServer(): Promise<number> {
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.on('data', (d) => {
      for (const line of d.toString().split('\n').filter(Boolean)) {
        const { n, wait } = JSON.parse(line);
        setTimeout(() => s.writable && s.write(`${JSON.stringify({ answer: n })}\n`), wait);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => server.close());
  return (server.address() as AddressInfo).port;
}

describe('connections', () => {
  it('never takes a late answer for the answer to the next request', async () => {
    const port = await slowServer();
    p = workerPool();
    const e = await p.open({ protocol: 'tcp', realConfig: { host: '127.0.0.1', port, framing: 'newline' } });
    await expect(e.execute(request('request', { payload: { n: 1, wait: 400 } }), within(150))).rejects.toThrow();
    const second = await e.execute(request('request', { payload: { n: 2, wait: 400 } }), within());
    expect(second.payload).toEqual({ answer: 2 });
  });
  it('survives deeply nested JSON and rules that cannot be evaluated', async () => {
    p = workerPool();
    const port = freePort();
    const c = {
      protocol: 'tcp',
      virtualConfig: { host: '127.0.0.1', port, framing: 'newline' },
      ...behavior(
        rule('', [{ type: 'reply', payload: '{"ok":true}' }], {
          when: { items: [{ left: 'request.payload.code', op: 'matches', right: '([' }] },
        }),
      ),
    };
    const system = await p.open(c, 'system', 'virtual');
    const s = net.connect(port, '127.0.0.1');
    cleanup.push(() => s.destroy());
    s.write(`${'['.repeat(200_000)}${']'.repeat(200_000)}\n{"code":"A"}\n`);
    const seen = await p.received(2, 'system');
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(p.traces.some((t) => t.error.startsWith('Rule failed'))).toBe(true);
    expect(p.states).not.toContain('system:crashed');
    await system.clearFaults();
  });
  it('opens a simulated OPC UA server only on the address it was given', async () => {
    const outside = Object.values(networkInterfaces())
      .flat()
      .find((n) => n && !n.internal && n.family === 'IPv4')?.address;
    if (!outside) return;
    p = workerPool();
    const port = freePort();
    await p.open({ protocol: 'opcua', virtualConfig: { port, nodes: 'ns=1;s=A,Int32,1' } }, 'system', 'virtual');
    const reach = (host: string) =>
      new Promise<boolean>((resolve) => {
        const s = net.connect({ host, port, timeout: 1000 });
        const done = (ok: boolean) => () => {
          s.destroy();
          resolve(ok);
        };
        s.once('connect', done(true)).once('error', done(false)).once('timeout', done(false));
      });
    expect([await reach('127.0.0.1'), await reach(outside)]).toEqual([true, false]);
  });
  it('gives up on an answer that never ends', async () => {
    const server = createServer((_, res) => {
      const chunk = Buffer.alloc(4 * 1024 * 1024, 65);
      const push = () => {
        while (res.write(chunk));
        res.once('drain', push);
      };
      res.on('error', () => {});
      push();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => {
      server.closeAllConnections();
      server.close();
    });
    p = workerPool();
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const e = await p.open({ protocol: 'rest', realConfig: { baseUrl } });
    await expect(e.execute(request('request'), within(20_000))).rejects.toThrow(/larger than/);
  });
  it('does not run a statement whose time was over before a connection was free', async () => {
    p = workerPool();
    const table = `wb_late_${Date.now().toString(36)}`;
    const config = { host: HOST, database: 'inloop', user: 'postgres', password: { $secret: 'pw' }, poolSize: 1 };
    const e = await p.open({ protocol: 'postgresql', realConfig: config });
    const sql = (operation: string, address: string, ms = 10_000) =>
      e.execute(request(operation, { address }), within(ms));
    await sql('execute', `CREATE TABLE ${table} (id int)`);
    const busy = sql('query', 'SELECT pg_sleep(1)');
    await expect(sql('execute', `INSERT INTO ${table} VALUES (1)`, 200)).rejects.toThrow();
    await busy;
    const left = await sql('query', `SELECT count(*)::int AS n FROM ${table}`);
    expect((left.payload as { rows: unknown[] }).rows).toEqual([{ n: 0 }]);
    const many = await sql('query', 'SELECT generate_series(1, 500000) AS n');
    expect(many.payload).toMatchObject({ rowCount: 500_000, truncated: true });
    expect((many.payload as { rows: unknown[] }).rows).toHaveLength(1000);
    await sql('execute', `DROP TABLE ${table}`);
  });
});

describe('WebSocket', () => {
  it('talks to a server that is not ours', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => server.once('listening', () => r()));
    cleanup.push(() => server.close());
    const seen: (string | undefined)[] = [];
    server.on('connection', (s, req) => {
      seen.push(req.headers.authorization);
      s.on('message', (d) => s.send(JSON.stringify({ echo: JSON.parse(d.toString()) })));
    });
    p = workerPool();
    const e = await p.open({
      protocol: 'websocket',
      realConfig: { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, token: { $secret: 'pw' } },
    });
    const r = await e.execute(request('request', { payload: { 상태: '완료' } }), within());
    expect(r.payload).toEqual({ echo: { 상태: '완료' } });
    expect(seen[0]).toMatch(/^Bearer /);
  });
});

describe('MariaDB', () => {
  it('says at once that the connection was lost', async () => {
    p = workerPool();
    // A relay in front of the real server, so the line can be cut while a query runs.
    const lines = new Set<net.Socket>();
    const relay = net.createServer((client) => {
      const server = net.connect(3306, HOST);
      for (const s of [client, server]) {
        lines.add(s);
        s.on('error', () => {});
      }
      client.pipe(server).pipe(client);
    });
    await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
    cleanup.push(() => relay.close());
    const e = await p.open({
      protocol: 'mariadb',
      realConfig: {
        host: '127.0.0.1',
        port: (relay.address() as AddressInfo).port,
        database: 'inloop',
        user: 'root',
        password: { $secret: 'pw' },
      },
    });
    const slow = e.execute(request('query', { address: 'SELECT SLEEP(20)' }), within());
    setTimeout(() => {
      for (const s of lines) s.destroy();
    }, 300);
    const t0 = performance.now();
    await expect(slow).rejects.toThrow(/lost|closed|ECONN/i);
    expect(performance.now() - t0).toBeLessThan(3000);
    const again = await e.execute(request('query', { address: 'SELECT 1 AS one' }), within());
    expect(again.payload).toMatchObject({ rows: [{ one: 1 }] });
  });
});

describe('testing a connection', () => {
  const channel = (protocol: string, extra: Partial<Channel>) =>
    Channel.parse({ id: `t-${protocol}`, systemId: 's', name: protocol, protocol, ...extra });
  const test = (c: Channel, binding: 'real' | 'virtual' = 'real') =>
    w!.invoke('channel.test', { channel: c, binding, environmentId: null });

  it('fails for every protocol when nobody is there', async () => {
    w = await startControlPlane();
    const port = freePort();
    const login = { host: '127.0.0.1', port, database: 'd', user: 'u' };
    const nobody: Record<string, ConfigRecord> = {
      rest: { baseUrl: `http://localhost:${port}/api` },
      tcp: { host: '127.0.0.1', port },
      websocket: { url: `ws://127.0.0.1:${port}` },
      mqtt: { url: `mqtt://127.0.0.1:${port}` },
      opcua: { url: `opc.tcp://127.0.0.1:${port}` },
      kafka: { brokers: `127.0.0.1:${port}` },
      postgresql: login,
      mariadb: login,
      mssql: login,
      oracle: { ...login, service: 'x' },
    };
    expect(Object.keys(nobody).sort()).toEqual(MANIFESTS.map((m) => m.protocol).sort());
    await Promise.all(
      Object.entries(nobody).map(async ([protocol, realConfig]) => {
        const r = await test(channel(protocol, { realConfig: { ...realConfig, connectTimeoutMs: 3000 } }));
        expect(r, protocol).toMatchObject({ ok: false });
        // Says why, and not only that something went wrong.
        expect(r.message, protocol).toMatch(new RegExp(`^${protocol}: .*(refused|connect|timed? ?out|NJS-)`, 'is'));
      }),
    );
  });
  it('asks a REST server without changing anything, and takes any answer for a sign of life', async () => {
    w = await startControlPlane();
    let status = 200;
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      if (status > 0) res.writeHead(status).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    const c = channel('rest', {
      realConfig: { baseUrl: `http://127.0.0.1:${port}/api`, auth: 'bearer', secret: 'token' },
    });
    try {
      for (status of [200, 302, 401, 404, 405, 500]) expect(await test(c), `${status}`).toMatchObject({ ok: true });
      expect(new Set(seen)).toEqual(new Set(['HEAD /api Bearer token']));
      status = 503;
      expect(await test(c)).toMatchObject({ ok: false, message: 'rest: The server answered HTTP 503' });
      // One that takes the call and never says a word.
      status = 0;
      const silent = await test(c);
      expect(silent).toMatchObject({ ok: false, message: 'rest: Timed out: no answer within 5 s' });
      expect(silent.durationMs).toBeLessThan(8000);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
  it('does not set off the rules of a simulated system', async () => {
    w = await startControlPlane();
    const c = channel('rest', {
      virtualConfig: { port: freePort() },
      ...behavior(rule('', [{ type: 'reply', payload: '{}' }])),
    });
    expect(await test(c, 'virtual')).toMatchObject({ ok: true });
    await w.save('systems', { id: 's', name: 's', role: 'MES' });
    await w.save('channels', c);
    await w.invoke('simulator.start', { channelId: c.id, environmentId: null });
    expect(await test(c, 'virtual')).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(await w.invoke('trace.live', null)).toEqual([]);
  });
});

describe('inloop', () => {
  it('stops a run that is still connecting', async () => {
    // Accepts the connection and never says a word.
    const silent = net.createServer(() => {});
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    cleanup.push(() => silent.close());
    w = await startControlPlane();
    await w.save('systems', { id: 's', name: 'S', role: 'MES' });
    await w.save('channels', {
      id: 'k',
      systemId: 's',
      name: 'K',
      protocol: 'kafka',
      realConfig: { brokers: `127.0.0.1:${(silent.address() as AddressInfo).port}`, subscribe: 'x' },
    });
    await w.save('environments', { id: 'real', name: 'Real', mode: 'real' });
    await w.save('scenarios', {
      id: 'sc',
      name: 'x',
      graph: chain({ e: ['expect', { channelId: 'k', observe: 'emitted' }] }),
    });
    const { runId } = await w.invoke('run.start', { scenarioId: 'sc', environmentId: 'real' });
    await new Promise((r) => setTimeout(r, 500));
    const t0 = performance.now();
    await w.invoke('run.cancel', { runId });
    expect((await w.finished(runId)).status).toBe('cancelled');
    expect(performance.now() - t0).toBeLessThan(8000);
  });
  it('writes no stored password to the disk, even when a system repeats it', async () => {
    w = await startControlPlane();
    const password = 'Sup3r-S3cret-Value';
    w.secrets.set('tok', password);
    // Answers with everything it was sent, as debug endpoints do.
    const server = createServer((req, res) => {
      res.setHeader('x-debug', String(req.headers.authorization));
      res.setHeader('set-cookie', 'sid=SESSION-COOKIE-1');
      res.end(JSON.stringify({ headers: req.headers }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => server.close());
    await w.save('systems', { id: 's', name: 'S', role: 'MES' });
    await w.save('channels', {
      id: 'r',
      systemId: 's',
      name: 'R',
      protocol: 'rest',
      realConfig: {
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        auth: 'bearer',
        secret: { $secret: 'tok' },
      },
    });
    await w.save('environments', { id: 'real', name: 'Real', mode: 'real' });
    await w.save('scenarios', {
      id: 'sc',
      name: 'x',
      graph: chain({
        a: [
          'action',
          {
            channelId: 'r',
            operation: 'request',
            saveAs: 'first',
            assertions: [{ left: 'payload.headers.authorization', op: 'eq', right: 'nothing' }],
          },
        ],
      }),
    });
    const r = await w.execute('sc', 'real');
    expect(r.status).toBe('failed');
    const errors = JSON.stringify((await w.invoke('monitor.errors', { minutes: 10 })).groups);
    expect(errors).toContain('expected eq nothing, got Bearer ***');
    expect(errors).not.toContain(password);
    const report = join(w.dir, 'report.html');
    await w.plane.exportReport(r.runId, 'html', 'en', report);
    for (const file of readdirSync(w.dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())) {
      const bytes = readFileSync(join(file.parentPath, file.name));
      expect([file.name, bytes.includes(password), bytes.includes('SESSION-COOKIE-1')]).toEqual([
        file.name,
        false,
        false,
      ]);
    }
  });
  it('keeps the other settings when one is changed', async () => {
    w = await startControlPlane();
    const ai = {
      enabled: true,
      provider: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:1',
      model: 'm',
      secretId: 'k1',
      sendPayloads: true,
    };
    await w.invoke('settings.set', { ai });
    expect(await w.invoke('settings.set', { theme: 'dark' })).toMatchObject({ language: 'ko', theme: 'dark', ai });
  });
  it('finds text with the characters that SQL treats as wildcards', async () => {
    w = await startControlPlane();
    const port = freePort();
    await w.save('systems', { id: 's', name: 'S', role: 'MES' });
    await w.save('channels', {
      id: 'r',
      systemId: 's',
      name: 'R',
      protocol: 'rest',
      virtualConfig: { port },
      ...behavior(rule('', [{ type: 'reply', payload: '{}' }])),
    });
    await w.save('environments', { id: 'sim', name: 'Sim', mode: 'simulation' });
    const send = (payload: string): ['action', Record<string, unknown>] => [
      'action',
      { channelId: 'r', operation: 'request', params: { method: 'POST' }, payload },
    ];
    await w.save('scenarios', {
      id: 'sc',
      name: 'x',
      graph: chain({ a: send('{"n":"A_1"}'), b: send('{"n":"AB1"}') }),
    });
    const { runId } = await w.execute('sc', 'sim');
    const found = await w.invoke('trace.query', { runId, text: 'A_1' });
    expect(found.items.length).toBeGreaterThan(0);
    expect(found.items.every((m) => JSON.stringify(m.payload).includes('A_1'))).toBe(true);
  });
});
