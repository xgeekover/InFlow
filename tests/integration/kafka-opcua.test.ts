import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DataType,
  MessageSecurityMode,
  OPCUACertificateManager,
  OPCUAServer,
  SecurityPolicy,
  StatusCodes,
  Variant,
} from 'node-opcua';
import { afterEach, describe, expect, it } from 'vitest';
import { behavior, rule } from '../helpers/bench.ts';
import { freePort, HOST, request, within, workerPool } from '../helpers/worker-pool.ts';

let p: ReturnType<typeof workerPool>;
afterEach(async () => {
  await p?.pool.closeAll();
});
const run = Date.now().toString(36);

describe('Kafka on a real broker', () => {
  const brokers = `${HOST}:9092`;
  const kafka = (name: string, extra = {}, config = {}) => ({
    protocol: 'kafka',
    virtualConfig: {
      brokers,
      createTopics: true,
      subscribe: `${run}.${name}.req`,
      peerSubscribe: `${run}.${name}.res`,
      ...config,
    },
    ...extra,
  });
  it('exchanges request and result with key and headers', async () => {
    p = workerPool();
    const c = kafka(
      'flow',
      behavior(
        rule('', [
          {
            type: 'send',
            address: `${run}.flow.res`,
            headers: { origin: 'ERP' },
            payload: '{"no":"{{request.payload.no}}","상태":"완료"}',
          },
        ]),
      ),
    );
    await p.open(c, 'system', 'virtual');
    const e = await p.open(c, 'peer', 'virtual');
    const sent = await e.execute(
      request('produce', { address: `${run}.flow.req`, params: { key: 'WO-1' }, payload: { no: 'WO-1' } }),
      within(),
    );
    expect(sent.status).toBe('acked');
    const [result] = await p.received(1, 'peer');
    expect(result).toMatchObject({
      address: `${run}.flow.res`,
      correlationId: 'corr-1',
      payload: { no: 'WO-1', 상태: '완료' },
      headers: { origin: 'ERP' },
    });
  });
  it.each(['gzip', 'snappy', 'lz4', 'zstd'])('delivers a burst with %s', async (compression) => {
    p = workerPool();
    const c = kafka(`burst-${compression}`, {}, { compression });
    await p.open(c, 'system', 'virtual');
    const e = await p.open(c, 'peer', 'virtual');
    await Promise.all(
      Array.from({ length: 1000 }, (_, i) =>
        e.execute(
          request('produce', {
            address: `${run}.burst-${compression}.req`,
            payload: { i, text: '가'.repeat(100) },
            correlationId: `${i}`,
          }),
          within(20_000),
        ),
      ),
    );
    const got = await p.received(1000, 'system');
    expect(new Set(got.map((t) => t.correlationId)).size).toBe(1000);
    expect(got).toHaveLength(1000);
  });
  it('explains a missing topic and a missing broker', async () => {
    p = workerPool();
    await expect(
      p.open({ id: 'a', protocol: 'kafka', realConfig: { brokers, subscribe: `${run}.never` } }),
    ).rejects.toThrow(/does not exist/);
    await expect(
      p.open({ id: 'b', protocol: 'kafka', realConfig: { brokers: '127.0.0.1:1', connectTimeoutMs: 500 } }),
    ).rejects.toThrow(/ECONNREFUSED|connect/i);
  });
});

describe('OPC UA', () => {
  const nodes = [
    'ns=1;s=PLC.State | String | IDLE',
    'ns=1;s=PLC.Speed | Double | 1.5',
    'ns=1;s=PLC.Count | Int32 | 0',
    'ns=1;s=PLC.Big | Int64 | -5',
    'ns=1;s=PLC.Run | Boolean | false',
  ].join('\n');
  it('simulates a PLC that reacts to commands', async () => {
    p = workerPool();
    const c = {
      protocol: 'opcua',
      virtualConfig: { port: freePort(), nodes, peerMonitor: 'ns=1;s=PLC.State', samplingMs: 20 },
      ...behavior(
        rule(
          'ns=1;s=PLC.Run',
          [
            { type: 'send', address: 'ns=1;s=PLC.State', payload: 'RUNNING' },
            { type: 'send', address: 'ns=1;s=PLC.State', payload: 'DONE', delayMs: 150 },
          ],
          { when: { items: [{ left: 'request.payload.value', op: 'eq', right: 'true' }] } },
        ),
      ),
    };
    const system = await p.open(c, 'system', 'virtual');
    const e = await p.open(c, 'peer', 'virtual');
    expect((await e.execute(request('read', { address: 'ns=1;s=PLC.Big' }), within())).payload).toMatchObject({
      value: -5,
      dataType: 'Int64',
      status: 'Good',
    });
    for (const [node, value] of [
      ['PLC.Speed', 42.25],
      ['PLC.Count', 7],
      ['PLC.Big', '9007199254740993'],
      ['PLC.Run', true],
    ] as const) {
      const w = await e.execute(request('write', { address: `ns=1;s=${node}`, payload: value }), within());
      expect(w).toMatchObject({ status: 'Good', failed: false });
      expect((await e.execute(request('read', { address: `ns=1;s=${node}` }), within())).payload).toMatchObject({
        value,
      });
    }
    const changes = await p.received(2, 'peer');
    expect(changes.map((t) => (t.payload as { value: string }).value)).toEqual(['RUNNING', 'DONE']);
    // A write of the same value is still a command the PLC received.
    await e.execute(request('write', { address: 'ns=1;s=PLC.Count', payload: 7 }), within());
    expect((await p.received(5, 'system')).filter((t) => t.address === 'ns=1;s=PLC.Count')).toHaveLength(2);
    await system.execute(request('set', { address: 'ns=1;s=PLC.State', payload: 'ALARM' }), within());
    expect(((await p.received(3, 'peer'))[2]!.payload as { value: string }).value).toBe('ALARM');
    await expect(
      e.execute(request('write', { address: 'ns=1;s=PLC.Count', payload: 'abc' }), within()),
    ).rejects.toThrow(/not a number/);
    expect(await e.execute(request('read', { address: 'ns=1;s=PLC.None' }), within())).toMatchObject({
      failed: true,
      status: 'BadNodeIdUnknown',
    });
  });
  it('uses encryption, a user name and methods on a separate server', async () => {
    p = workerPool();
    const manager = new OPCUACertificateManager({
      rootFolder: mkdtempSync(join(tmpdir(), 'pki-')),
      automaticallyAcceptUnknownCertificate: true,
    });
    await manager.initialize();
    const server = new OPCUAServer({
      port: freePort(),
      hostname: '127.0.0.1',
      resourcePath: '/UA/Real',
      serverCertificateManager: manager,
      allowAnonymous: false,
      securityPolicies: [SecurityPolicy.Basic256Sha256],
      securityModes: [MessageSecurityMode.SignAndEncrypt],
      userManager: { isValidUser: (user: string, password: string) => user === 'op' && password === 'wb_test_Pw1' },
    });
    await server.initialize();
    const space = server.engine.addressSpace!;
    const ns = space.getOwnNamespace();
    const robot = ns.addObject({ organizedBy: space.rootFolder.objects, browseName: 'Robot', nodeId: 's=Robot' });
    ns.addMethod(robot, {
      browseName: 'Move',
      nodeId: 's=Robot.Move',
      inputArguments: [{ name: 'x', dataType: DataType.Double }],
      outputArguments: [{ name: 'r', dataType: DataType.Double }],
    }).bindMethod((inputs, _c, cb) =>
      cb(null, {
        statusCode: StatusCodes.Good,
        outputArguments: [new Variant({ dataType: DataType.Double, value: Number(inputs[0]!.value) * 2 })],
      }),
    );
    await server.start();
    const url = `opc.tcp://127.0.0.1:${server.endpoints[0]!.port}/UA/Real`;
    const secure = {
      url,
      securityMode: 'SignAndEncrypt',
      securityPolicy: 'Basic256Sha256',
      user: 'op',
      password: { $secret: 'pw' },
    };
    try {
      await expect(p.open({ id: 'x', protocol: 'opcua', realConfig: secure })).rejects.toThrow();
      await expect(
        p.open({
          id: 'y',
          protocol: 'opcua',
          realConfig: { ...secure, trustUnknown: true, password: { $secret: 'other' } },
        }),
      ).rejects.toThrow(/Identity|Access|rejected/i);
      const e = await p.open({ id: 'z', protocol: 'opcua', realConfig: { ...secure, trustUnknown: true } });
      const r = await e.execute(
        request('call', { address: 'ns=1;s=Robot.Move', params: { objectId: 'ns=1;s=Robot' }, payload: [21] }),
        within(),
      );
      expect(r).toMatchObject({ status: 'Good', payload: [42] });
    } finally {
      await p.pool.closeAll();
      await server.shutdown(0);
    }
  });
  it('comes back after the server restarts', async () => {
    p = workerPool();
    const c = { protocol: 'opcua', virtualConfig: { port: freePort(), nodes } };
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
    let ok = false;
    for (let i = 0; i < 100 && !ok; i++) {
      await new Promise((r) => setTimeout(r, 100));
      ok = await e.execute(request('read', { address: 'ns=1;s=PLC.State' }), within(1000)).then(
        (r) => !r.failed,
        () => false,
      );
    }
    expect(ok).toBe(true);
    expect(p.states).toContain('peer:down');
  });
});
