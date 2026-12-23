// Temporary: where do the first OPC UA connections spend their time?
import { mkdtempSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const t0 = performance.now();
let last = t0;
const mark = (s: string) => {
  const n = performance.now();
  console.log(`${s.padEnd(34)} ${Math.round(n - last)} ms`);
  last = n;
};
const profiler = new Session();
profiler.connect();
await profiler.post('Profiler.enable');
await profiler.post('Profiler.start');
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
const opcua = await import('node-opcua');
mark('import node-opcua');
const { opcuaAdapter } = await import('../src/adapters/opcua/adapter.ts');
mark('import adapter');
const dataDir = mkdtempSync(join(tmpdir(), 'diag-'));
for (const [C, names] of [
  [opcua.OPCUACertificateManager, ['initialize', 'dispose']],
  [opcua.OPCUAServer, ['initialize', 'start', 'shutdown', 'createDefaultCertificate', 'initializeCM']],
  [opcua.OPCUAClient, ['connect', 'createSession', 'createDefaultCertificate', 'disconnect']],
] as [any, string[]][]) {
  // The classes that are created are subclasses, so the chain of each is patched.
  for (const name of names) {
    let p = C.prototype;
    while (p && !Object.hasOwn(p, name)) p = Object.getPrototypeOf(p);
    if (!p) continue;
    const f = p[name];
    p[name] = function (...a: unknown[]) {
      const s = performance.now();
      const r = f.apply(this, a);
      const done = () => console.log(`    ${C.name}.${name} ${Math.round(performance.now() - s)} ms`);
      if (r?.then) r.then(done, done);
      return r;
    };
  }
}
for (const round of [1, 2]) {
  const ctx: any = { receive: async () => {}, lost: () => {}, dataDir };
  const server = opcuaAdapter.createSimulator!(
    { host: '127.0.0.1', port: 48499 + round, path: '/UA/Diag', nodes: 'ns=1;s=A|Boolean|false' } as any,
    ctx,
  );
  await server.open();
  mark(`round ${round}: simulator open`);
  const client = opcuaAdapter.createClient(
    { url: `opc.tcp://127.0.0.1:${48499 + round}/UA/Diag`, monitor: ['ns=1;s=A'], connectTimeoutMs: 60000 } as any,
    ctx,
  );
  await client.open();
  mark(`round ${round}: client open`);
  await client.close();
  mark(`round ${round}: client close`);
  await server.close();
  mark(`round ${round}: simulator close`);
}
console.log(`event loop: max ${Math.round(loop.max / 1e6)} ms`);
const { profile } = await profiler.post('Profiler.stop');
const self = new Map<string, number>();
const byId = new Map(profile.nodes.map((n) => [n.id, n]));
profile.samples!.forEach((id, i) => {
  const { functionName, url, lineNumber } = byId.get(id)!.callFrame;
  const k = `${functionName || '(anonymous)'} ${url.replace(/.*node_modules\//, '')}:${lineNumber}`;
  self.set(k, (self.get(k) ?? 0) + profile.timeDeltas![i]!);
});
for (const [k, us] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 14)) console.log(`${Math.round(us / 1000)} ms  ${k}`);
console.log('total', Math.round(performance.now() - t0));
process.exit(0);
