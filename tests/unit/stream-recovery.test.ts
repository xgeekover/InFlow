import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { tcpAdapter } from '../../src/adapters/tcp/adapter.ts';
import { websocketAdapter } from '../../src/adapters/websocket/adapter.ts';
import type { ProtocolAdapter } from '../../src/core/port.ts';
import type { WorkflowRequest } from '../../src/engine/services.ts';
import { createSource, type SourceDeps } from '../../src/stream/sources.ts';
import { StreamStore } from '../../src/stream/store.ts';
import { graph } from '../helpers/graph.ts';
import { memoryWorld, stream, until } from '../helpers/stream.ts';
import { freePort } from '../helpers/worker-pool.ts';

const SOURCE = { channelId: 'ch' };
const SINK = { channelId: 'ch', operation: 'put' };
const COUNT = [{ fn: 'count', field: '', as: 'n' }];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const windowed = (window: Record<string, unknown>, sink: Record<string, unknown> = {}) =>
  graph(
    { in: ['source', SOURCE], w: ['window', { aggregates: COUNT, ...window }], out: ['sink', { ...SINK, ...sink }] },
    ['in>w', 'w>out'],
  );
const fault = {
  kind: 'error',
  direction: 'both',
  status: '500',
  probability: 1,
  limit: 0,
  ms: 0,
  jitterMs: 0,
  copies: 1,
};
const disconnect = { kind: 'disconnect', ms: 10 } as never;
const connectionError = (code: string) => Object.assign(new Error(code), { code });
const counts = (d: { payload: unknown }[]) => d.map((x) => (x.payload as { n: number }).n);

describe('windows and connections', () => {
  it('connects again while events wait in a window, and counts none of them twice', async () => {
    const { world, adapter } = memoryWorld();
    world.push(5);
    const { runtime } = stream(adapter, { graph: windowed({ by: 'count', count: 10 }) });
    await runtime.start();
    await until(() => runtime.now().inFlight === 5);
    runtime.inject({ nodeId: 'in', spec: disconnect });
    await until(() => runtime.now().counters.reconnects === 1);
    world.push(20);
    await until(() => world.delivered.length === 2);
    expect(counts(world.delivered)).toEqual([10, 10]);
    expect(runtime.now().counters.read).toBe(25);
    await runtime.stop('stop', 500);
    // The end gives out what the last window has.
    expect(counts(world.delivered)).toEqual([10, 10, 5]);
  });
  it('reads events of a source that was made again and counts from the beginning', async () => {
    const { world, adapter } = memoryWorld();
    world.push(10);
    const { runtime } = stream(adapter, { graph: windowed({ by: 'count', count: 5 }) });
    await runtime.start();
    await until(() => world.committed.get('0') === 10);
    await wait(20);
    world.partitions[0] = [];
    world.committed.clear();
    world.push(5);
    runtime.inject({ nodeId: 'in', spec: disconnect });
    await until(() => world.delivered.length === 3);
    await runtime.stop('stop', 500);
  });
  it('takes every row of a query, also when several have the same cursor or a lower one', async () => {
    const { world, adapter } = memoryWorld();
    const rows = [7, 7, 7, 9, 8].map((seq, id) => ({ id, seq }));
    Object.assign(adapter.manifest, { source: { ...adapter.manifest.source, kind: 'poll' } });
    const make = adapter.createClient;
    let asked = 0;
    adapter.createClient = (config, ctx) => {
      const endpoint = make(config, ctx);
      return {
        ...endpoint,
        execute: async (op, signal) =>
          op.address === 'query'
            ? { status: 'ok', headers: {}, payload: { rows: asked++ === 0 ? rows : [] } }
            : endpoint.execute(op, signal),
      };
    };
    const { runtime } = stream(adapter, {
      graph: graph(
        { in: ['source', { ...SOURCE, query: 'query', cursorField: 'seq', cursorStart: '0' }], out: ['sink', SINK] },
        ['in>out'],
      ),
    });
    await runtime.start();
    await until(() => world.delivered.length === 5);
    expect(world.delivered.map((d) => (d.payload as { id: number }).id)).toEqual([0, 1, 2, 3, 4]);
    await runtime.stop('stop', 500);
  });
  it('stops reading while a window that is due cannot be delivered', async () => {
    const { world, adapter } = memoryWorld();
    world.push(100_000, (i) => ({ id: i, k: i % 50 }));
    world.receive = () => new Promise(() => {});
    const { runtime } = stream(adapter, {
      graph: windowed({ by: 'time', ms: 100, key: 'payload.k' }, { batchSize: 1 }),
      queueSize: 20,
    });
    await runtime.start();
    await until(() => runtime.now().queues.out!.size === 20);
    await wait(300);
    const { read } = runtime.now().counters;
    world.push(100_000, (i) => ({ id: i, k: i % 50 }));
    await wait(500);
    expect(runtime.now().counters.read).toBe(read);
    // Not even a target that never answers holds up the end.
    const t0 = Date.now();
    expect(await runtime.stop('stop', 300)).toEqual({ complete: false });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('gives out a window that never fills when the sources are empty for good', async () => {
    const { world, adapter } = memoryWorld();
    world.push(5);
    const { runtime } = stream(adapter, { graph: windowed({ by: 'count', count: 10 }) });
    await runtime.start();
    expect(await runtime.stop('drain', 5000)).toEqual({ complete: true });
    expect(counts(world.delivered)).toEqual([5]);
  });
});

describe('starting workflows', () => {
  const triggered = (batchSize: number) =>
    graph({ in: ['source', SOURCE], t: ['trigger', { workflowId: 'w', batchSize, lingerMs: 30, maxPending: 1 }] }, [
      'in>t',
    ]);
  type Start = Omit<WorkflowRequest, 'wait'>;
  const memory = () => {
    const runs = new Map<string, unknown[]>();
    const startWorkflows = async (requests: unknown[]) => {
      for (const r of requests as Start[])
        if (!runs.has(r.requestKey))
          runs.set(
            r.requestKey,
            (r.input.events as { payload: unknown }[]).map((e) => e.payload),
          );
    };
    return { runs, startWorkflows };
  };
  const store = () => join(mkdtempSync(join(tmpdir(), 'fc-')), 's.db');

  it('gives other events another run, also when they begin with the same one', async () => {
    const { world, adapter } = memoryWorld();
    const { runs, startWorkflows } = memory();
    const file = store();
    world.push(1, () => 'a', 0);
    world.push(1, () => 'b', 1);
    // Ends before the position is saved, as in a crash.
    const first = stream(adapter, { graph: triggered(2), commitMs: 60_000 }, { store: file, startWorkflows });
    await first.runtime.start();
    await until(() => runs.size === 1);
    world.committed.clear();
    await first.runtime.stop('stop', 500);
    world.committed.clear();
    world.push(1, () => 'c', 0);
    const second = stream(adapter, { graph: triggered(2) }, { store: file, startWorkflows });
    await second.runtime.start();
    await until(() => (world.committed.get('0') ?? 0) === 2 && world.committed.get('1') === 1);
    await second.runtime.stop('stop', 500);
    expect(new Set([...runs.values()].flat())).toEqual(new Set(['a', 'b', 'c']));
  });
  it('runs once after a crash, and again when somebody goes back in time', async () => {
    const { world, adapter } = memoryWorld();
    const { runs, startWorkflows } = memory();
    const file = store();
    world.push(3);
    const once = async (sinceTs: number | null) => {
      world.committed.clear();
      const { runtime } = stream(adapter, { graph: triggered(1) }, { store: file, startWorkflows, sinceTs });
      await runtime.start();
      await until(() => world.committed.get('0') === 3);
      await runtime.stop('stop', 500);
      return runs.size;
    };
    expect(await once(null)).toBe(3);
    expect(await once(null)).toBe(3);
    expect(await once(0)).toBe(6);
  });
  it('forgets what it has seen when somebody goes back in time', async () => {
    const { world, adapter } = memoryWorld();
    const file = store();
    world.push(3);
    const g = graph({ in: ['source', SOURCE], d: ['dedupe', { key: 'payload.id' }], out: ['sink', SINK] }, [
      'in>d',
      'd>out',
    ]);
    for (const [sinceTs, total] of [
      [null, 3],
      [null, 3],
      [0, 6],
    ] as const) {
      world.committed.clear();
      const { runtime } = stream(adapter, { graph: g }, { store: file, sinceTs });
      await runtime.start();
      await until(() => world.committed.get('0') === 3);
      await runtime.stop('stop', 500);
      expect(world.delivered).toHaveLength(total);
    }
  });
});

describe('outputs that are away', () => {
  it('waits for a target that cannot be reached, however long, although it connects only with a request', async () => {
    const { world, adapter } = memoryWorld();
    let away = true;
    let tries = 0;
    world.receive = async (ops) => {
      if (!away) return undefined;
      tries++;
      return ops.map(() => connectionError('ECONNREFUSED'));
    };
    const { runtime } = stream(adapter, {
      graph: graph(
        { in: ['source', SOURCE], out: ['sink', { ...SINK, retry: { attempts: 1, delayMs: 1, backoff: 1 } }] },
        ['in>out'],
      ),
    });
    await runtime.start();
    world.push(3);
    await until(() => tries >= 5, 15_000);
    expect(runtime.now()).toMatchObject({ state: 'waiting', counters: { dead: 0 } });
    away = false;
    await until(() => world.delivered.length === 3, 15_000);
    await until(() => runtime.now().state === 'running');
    await runtime.stop('stop', 500);
  }, 40_000);
  it('says that it runs again after an outage of two lanes', async () => {
    const { world, adapter } = memoryWorld();
    let away = true;
    // The first connection takes long to close, so the other lane is connected again meanwhile.
    const create = adapter.createClient.bind(adapter);
    let made = 0;
    adapter.createClient = (config, ctx) => {
      const endpoint = create(config, ctx);
      const slow = made++ === 0;
      return { ...endpoint, close: () => wait(slow ? 500 : 1) } as typeof endpoint;
    };
    world.receive = async () => {
      if (!away) return undefined;
      await wait(20);
      throw connectionError('ECONNRESET');
    };
    const { runtime } = stream(adapter, {
      graph: graph({ in: ['source', SOURCE], out: ['sink', { ...SINK, batchSize: 1, lanes: 2 }] }, ['in>out']),
    });
    await runtime.start();
    world.push(2);
    await wait(60);
    away = false;
    await until(() => world.delivered.length === 2);
    await until(() => runtime.now().state === 'running');
    await runtime.stop('stop', 500);
  });
});

describe('dead letters that are tried again', () => {
  const once = { batchSize: 1, retry: { attempts: 1, delayMs: 1, backoff: 1 } };
  const refuse = async (ops: unknown[]) => ops.map(() => new Error('refused'));
  const letters = (runtime: object) => (runtime as { store: StreamStore }).store;

  it('stay until they are delivered, also behind a step that drops what comes twice', async () => {
    const { world, adapter } = memoryWorld();
    const { runtime } = stream(adapter, {
      graph: graph(
        { in: ['source', SOURCE], d: ['dedupe', { key: 'payload.id' }], out: ['sink', { ...SINK, ...once }] },
        ['in>d', 'd>out'],
      ),
    });
    await runtime.start();
    runtime.inject({ nodeId: 'in', spec: fault as never });
    world.push(1);
    await until(() => runtime.now().counters.dead === 1);
    runtime.inject({ nodeId: 'in', spec: null });
    world.receive = refuse;
    const store = letters(runtime);
    store.requestRetry(null);
    await until(() => store.dead(10, 0, '').items[0]?.nodeId === 'out');
    expect(store.dead(10, 0, '').items).toMatchObject([{ status: 'dead', error: 'refused' }]);
    world.receive = null;
    store.requestRetry(null);
    await until(() => world.delivered.length === 1);
    await until(() => store.deadCount() === 0);
    await runtime.stop('stop', 500);
  });
  it('do not hold up the position of a window they went into', async () => {
    const { world, adapter } = memoryWorld();
    const { runtime } = stream(adapter, { graph: windowed({ by: 'count', count: 3 }, once) });
    await runtime.start();
    runtime.inject({ nodeId: 'in', spec: fault as never });
    world.push(1);
    await until(() => runtime.now().counters.dead === 1);
    runtime.inject({ nodeId: 'in', spec: null });
    world.push(2);
    world.receive = refuse;
    const store = letters(runtime);
    store.requestRetry(null);
    // The window is the letter now, with all that went into it.
    await until(() => store.dead(10, 0, '').items[0]?.nodeId === 'out');
    expect(store.deadCount()).toBe(1);
    world.receive = null;
    world.push(30);
    await until(() => world.committed.get('0') === 33);
    await runtime.stop('stop', 500);
  });
  it('that were too large to be kept are not sent without their content', async () => {
    const { world, adapter } = memoryWorld();
    const { runtime } = stream(adapter, {
      graph: graph({ in: ['source', SOURCE], out: ['sink', { ...SINK, ...once }] }, ['in>out']),
    });
    world.receive = refuse;
    await runtime.start();
    world.push(1, () => ({ text: 'x'.repeat(1_100_000) }));
    await until(() => runtime.now().counters.dead === 1);
    world.receive = null;
    const store = letters(runtime);
    store.requestRetry(null);
    await until(() => /too large/.test(store.dead(10, 0, '').items[0]!.error));
    expect(world.delivered).toHaveLength(0);
    await runtime.stop('stop', 500);
  });
});

describe('inbox', () => {
  const inbox = (
    data: Record<string, unknown>,
    settings: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
    real?: { name: string; config: Record<string, unknown> },
  ) => {
    let receive!: (m: unknown) => Promise<unknown>;
    const store = new StreamStore(join(mkdtempSync(join(tmpdir(), 'fc-')), 's.db'));
    const events: string[] = [];
    const source = createSource({
      nodeId: 'n',
      data: { listen: false, address: '', overflow: 'block', ...data } as never,
      spec: { config: real?.config ?? {} } as never,
      adapter:
        (real && { tcp: tcpAdapter, websocket: websocketAdapter }[real.name]) ??
        ({
          manifest: { label: 'x', source: { kind: 'push', ...extra } },
          createClient: (_: unknown, ctx: { receive: typeof receive }) => {
            receive = ctx.receive;
            return { open: async () => {}, close: async () => {} };
          },
        } as unknown as ProtocolAdapter),
      codec: null,
      store,
      worker: 0,
      settings: { pipelineId: 'p', inboxSize: 10, retentionMs: 1, buffer: 1, ...settings },
      env: {},
      sinceTs: null,
      resume: () => null,
      lost: (r) => events.push(`lost ${r}`),
      dropped: (n) => events.push(`dropped ${n}`),
    } satisfies SourceDeps);
    const send = (payload: unknown = {}) => receive({ operation: 'm', address: 'a', headers: {}, payload });
    return { source, store, events, send };
  };

  it('keeps nothing behind for every time it was asked in vain', async () => {
    const { source } = inbox({});
    await source.open();
    for (let i = 0; i < 50; i++) await source.read(10, 1);
    expect((source as unknown as { readers: unknown[] }).readers).toHaveLength(0);
    await source.close();
  });
  it('lets only so many senders wait for room', async () => {
    const { source, events, send } = inbox({ overflow: 'block' });
    await source.open();
    await Promise.all(Array.from({ length: 10 }, () => send()));
    const parked = Array.from({ length: 1000 }, () => send().catch((e: Error) => e));
    expect(await send()).toEqual({ status: '503', headers: {} });
    expect(events).toEqual(['dropped 1']);
    await source.close();
    // They were here already, so they are kept for the next start, and may be told so.
    expect((await Promise.all(parked)).every((r) => (r as { status: string }).status === '202')).toBe(true);
  });
  it('turns nobody away when the connection stops reading by itself', async () => {
    const { source, events, send } = inbox({ overflow: 'block' }, {}, { paces: true });
    await source.open();
    const all = Promise.all(Array.from({ length: 5000 }, () => send()));
    let read = 0;
    while (read < 5000) read += (await source.read(500, 50)).length;
    expect((await all).every((r) => (r as { status: string }).status === '202')).toBe(true);
    expect(events).toEqual([]);
    await source.close();
  });
  it.each(['tcp', 'websocket'])(
    'keeps what a server over %s sent before it hung up, also when reading is slow',
    async (name) => {
      const port = freePort();
      const lines = Array.from({ length: 3000 }, (_, i) => `m${i}`);
      const server =
        name === 'tcp'
          ? net.createServer((s) => s.end(lines.map((l) => `${l}\n`).join(''))).listen(port, '127.0.0.1')
          : new WebSocketServer({ host: '127.0.0.1', port }).on('connection', (s) => {
              for (const l of lines) s.send(l);
              s.close();
            });
      await new Promise((r) => server.once('listening', r));
      const config = { host: '127.0.0.1', port, framing: 'newline', url: `ws://127.0.0.1:${port}/` };
      const { source, store, events } = inbox({ overflow: 'block' }, { inboxSize: 100 }, {}, { name, config });
      await source.open();
      let read = 0;
      // Leaves the last ones unread, so that the connection always ends before the reader does.
      while (!events.some((e) => e.startsWith('lost'))) {
        if (read < lines.length - 100) read += (await source.read(50, 5)).length;
        else await wait(5);
      }
      expect(read).toBeLessThan(lines.length);
      // What the pipeline does when a connection is lost.
      await source.close();
      expect(store.next(0, 5000).map((r) => Buffer.from(r.payload as Uint8Array).toString())).toEqual(lines);
      expect(events.filter((e) => e.startsWith('dropped'))).toEqual([]);
      server.close();
    },
  );
  it('keeps what has arrived when it is stopped with a full inbox, and reads it after the next start', async () => {
    const port = freePort();
    const config = { host: '127.0.0.1', port, framing: 'newline' };
    const { source, store, events } = inbox(
      { overflow: 'block', listen: true },
      { inboxSize: 100 },
      {},
      { name: 'tcp', config },
    );
    await source.open();
    const senders = await Promise.all(
      Array.from({ length: 5 }, async (_, c) => {
        const socket = net.connect(port, '127.0.0.1');
        await new Promise((r) => socket.on('connect', r));
        socket.write(Array.from({ length: 1000 }, (_, i) => `${c}-${i}\n`).join(''));
        return socket;
      }),
    );
    await wait(300);
    expect((await source.lag()).inbox).toBeGreaterThanOrEqual(256);
    await source.close();
    const kept = store.next(0, 10_000).map((r) => Buffer.from(r.payload as Uint8Array).toString());
    // All that was read from the network, far more than the inbox takes. The rest never came in.
    expect(kept.length).toBeGreaterThanOrEqual(1000);
    for (let c = 0; c < 5; c++) {
      const own = kept.filter((k) => k.startsWith(`${c}-`));
      expect(own).toEqual(Array.from({ length: own.length }, (_, i) => `${c}-${i}`));
    }
    expect(events).toEqual([]);
    for (const s of senders) s.destroy();
  });
  it('saves the cursor of several rows with the same one only when all of them are done', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-'));
    const adapter = {
      manifest: { label: 'x', source: { kind: 'poll' }, operations: [{ name: 'query' }] },
      createClient: () => ({
        open: async () => {},
        close: async () => {},
        execute: async () => ({ payload: { rows: [4, 5, 5, 5, 6].map((seq) => ({ seq })) } }),
      }),
    } as unknown as ProtocolAdapter;
    const source = createSource({
      nodeId: 'n',
      data: { cursorStart: '0', cursorField: 'seq', query: '', pollMs: 1 } as never,
      spec: { config: {} } as never,
      adapter,
      codec: null,
      store: new StreamStore(join(dir, 's.db')),
      worker: 0,
      settings: { pipelineId: 'p', inboxSize: 10, retentionMs: 1, buffer: 1 },
      env: {},
      sinceTs: null,
      resume: () => null,
      lost: () => {},
      dropped: () => {},
    });
    await source.open();
    const rows = await source.read(10, 1);
    expect(rows.map((r) => r.position)).toEqual(['4', '4', '4', '5', '6']);
    expect(rows.map((r) => r.name)).toEqual(['4', '5', '5#1', '5#2', '6']);
  });
  it.each(['tcp', 'websocket'])('loses nothing of a burst over %s that is much larger than the inbox', async (name) => {
    const port = freePort();
    const dir = mkdtempSync(join(tmpdir(), 'fc-'));
    const store = new StreamStore(join(dir, 's.db'));
    const events: string[] = [];
    const source = createSource({
      nodeId: 'n',
      data: { listen: true, address: '', overflow: 'block' } as never,
      spec: { config: { host: '127.0.0.1', port, framing: 'newline', path: '/' }, dataDir: dir } as never,
      adapter: name === 'tcp' ? tcpAdapter : websocketAdapter,
      codec: null,
      store,
      worker: 0,
      settings: { pipelineId: 'p', inboxSize: 100, retentionMs: 1, buffer: 1 },
      env: {},
      sinceTs: null,
      resume: () => null,
      lost: (r) => events.push(`lost ${r}`),
      dropped: (n) => events.push(`dropped ${n}`),
    });
    await source.open();
    const lines = Array.from({ length: 10_000 }, (_, i) => `m${i}`);
    let end: () => void;
    if (name === 'tcp') {
      const socket = net.connect(port, '127.0.0.1');
      socket.write(lines.map((l) => `${l}\n`).join(''));
      end = () => socket.destroy();
    } else {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
      await new Promise((r) => socket.addEventListener('open', r));
      for (const l of lines) socket.send(l);
      end = () => socket.close();
    }
    const got: unknown[] = [];
    for (let quiet = 0; got.length < lines.length && quiet < 20; quiet++)
      for (const r of await source.read(500, 100)) {
        got.push(r.decode());
        quiet = 0;
      }
    expect(got).toEqual(lines);
    expect(events).toEqual([]);
    end();
    await source.close();
    store.close();
  });
  it('tells the sender when an event could not be kept, and asks for a new connection', async () => {
    const { source, store, events, send } = inbox({});
    await source.open();
    store.receive = () => {
      throw new Error('disk full');
    };
    await expect(send()).rejects.toThrow('disk full');
    expect(events).toContain('lost Events cannot be kept: disk full');
    await source.close();
  });
});

describe('the name that brokers know a stream by', () => {
  it('stays the old one for a stream from before the app was renamed', () => {
    const file = () => join(mkdtempSync(join(tmpdir(), 'fc-')), 's.db');
    const fresh = new StreamStore(file());
    expect(fresh.brokerName()).toBe('inloop');
    fresh.installation();
    expect(fresh.brokerName()).toBe('inloop');
    fresh.close();
    const at = file();
    const former = new StreamStore(at);
    // Version 2.0.0 asked for this whenever a stream began to listen.
    former.installation();
    former.close();
    const again = new StreamStore(at);
    expect(again.brokerName()).toBe('flowcraft');
    again.close();
    // Versions 2.1.0 to 2.2.1 wrote their name down.
    const later = file();
    const inflow = new StreamStore(later);
    inflow.savePositions({ 'broker-name': 'inflow' });
    inflow.installation();
    inflow.close();
    const now = new StreamStore(later);
    expect(now.brokerName()).toBe('inflow');
    now.close();
  });
});
