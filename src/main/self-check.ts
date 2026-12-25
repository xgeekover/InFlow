import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { app } from 'electron';
import type { Events, PluginInfo, RequestName, Responses } from '../shared/ipc.ts';
import { Channel, type LoadTest, Workflow } from '../shared/model.ts';
import type { EngineProcess } from './engine-process.ts';
import type { SecretVault } from './secret-vault.ts';

interface CheckResult {
  name: string;
  ok: boolean;
  ms: number;
  note: string;
}
/** `targets` lists real servers to reach from the packaged app: `[{name, channel, secret?}]`. */
interface Plan {
  out: string;
  /** Folder of a plugin to install. */
  plugin?: string;
  targets?: { name: string; channel: Channel; secret?: string }[];
}

const LOGIN = { host: '127.0.0.1', port: 1, user: 'x', database: 'x' };
const NOBODY = {
  rest: { baseUrl: 'http://localhost:1' },
  mqtt: { url: 'mqtt://127.0.0.1:1' },
  kafka: { brokers: '127.0.0.1:1' },
  postgresql: LOGIN,
  mariadb: LOGIN,
  mssql: LOGIN,
  oracle: { ...LOGIN, service: 'NOBODY' },
};

/**
 * Proves that this very build works on this very PC: both engine processes, Workers, database,
 * every driver, whole scenarios, a stream, a virtual line, a load test and a plugin. `--self-check=<plan.json>` runs it without opening a window.
 */
export async function runSelfCheck(engine: EngineProcess, vault: SecretVault, planFile: string): Promise<number> {
  const plan = JSON.parse(readFileSync(planFile, 'utf8')) as Plan;
  const results: CheckResult[] = [];
  mkdirSync(dirname(plan.out), { recursive: true });
  /** After every check, so that a run that is ended from outside still says how far it came. */
  const save = (complete: boolean): boolean => {
    const ok = complete && results.every((r) => r.ok);
    const { platform, arch } = process;
    const about = { ok, complete, version: app.getVersion(), packaged: app.isPackaged, platform, arch, results };
    writeFileSync(plan.out, JSON.stringify(ok ? about : { ...about, log: engine.log.join('') }, null, 2));
    return ok;
  };
  const check = async (name: string, work: () => Promise<string>) => {
    const t0 = performance.now();
    try {
      const note = await Promise.race([
        work(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('No answer within 60 s')), 60_000)),
      ]);
      results.push({ name, ok: true, ms: Math.round(performance.now() - t0), note });
    } catch (e) {
      results.push({ name, ok: false, ms: Math.round(performance.now() - t0), note: (e as Error).message });
    }
    save(false);
  };
  const ask = <K extends RequestName>(name: K, input: unknown) => engine.call<Responses[K]>('request', { name, input });

  await check('engine starts', async () => {
    await engine.start();
    return `electron ${process.versions.electron}, node ${process.versions.node}`;
  });
  await check('protocols', async () => (await ask('catalog.manifests', null)).map((m) => m.protocol).join(', '));
  await check('credential store', async () => {
    const { protection, backend } = vault.status();
    const sealed = vault.seal('self-check', 'value-1');
    if (vault.resolve([sealed])['self-check'] !== 'value-1') throw new Error('A saved value could not be read back');
    if (sealed.ciphertext && Buffer.from(sealed.ciphertext, 'base64').includes('value-1'))
      throw new Error('The stored value is readable');
    vault.forget('self-check');
    return `${protection} (${backend})`;
  });
  /** Starts something and waits for the end of exactly that. */
  const finish = async (start: () => Promise<{ runId: string }>) => {
    const ended = new Map<string, Events['run.finished']>();
    let wake = () => {};
    const off = engine.onEvent((name, data) => {
      if (name !== 'run.finished') return;
      const e = data as Events['run.finished'];
      ended.set(e.runId, e);
      wake();
    });
    try {
      const { runId } = await start();
      while (!ended.has(runId))
        await new Promise<void>((r) => {
          wake = r;
        });
      const { status, error } = ended.get(runId)!;
      if (status !== 'passed') throw new Error(error || status);
      return (await ask('run.get', { runId })).run;
    } finally {
      off();
    }
  };
  await check('sample', async () => `${(await ask('sample.install', null)).scenarioIds.length} scenarios`);
  // The last one runs a virtual line and a stream together, in the second process.
  for (const id of ['smp-sc-flow', 'smp-sc-fault', 'smp-sc-factory']) {
    await check(`scenario ${id}`, async () => {
      const run = await finish(() => ask('run.start', { scenarioId: id, environmentId: 'smp-env-sim' }));
      for (const format of ['html', 'xlsx']) {
        const path = `${plan.out}.${id}.${format}`;
        await engine.call('exportReport', { runId: run.id, format, language: 'ko', path });
        if (!readFileSync(path).includes(format === 'html' ? run.scenarioName : 'xl/worksheets/sheet4.xml'))
          throw new Error(`The ${format} report is not complete`);
      }
      return `${run.summary!.steps.passed} steps, ${run.summary!.messages} messages`;
    });
  }
  await check('workflow with files', async () => {
    const run = await finish(() => ask('workflow.start', { workflowId: 'smp-wf-daily', input: {} }));
    return `${run.summary!.steps.passed} steps`;
  });
  await check('workflow goes on after its process died', async () => {
    const wait: Workflow = Workflow.parse({
      id: 'self-check-wait',
      name: 'Wait',
      graph: {
        nodes: [
          { id: 's', kind: 'start', x: 0, y: 0, data: {} },
          { id: 'd', kind: 'delay', x: 0, y: 0, data: { ms: 1500 } },
          { id: 'e', kind: 'end', x: 0, y: 0, data: {} },
        ],
        edges: [
          { id: '1', source: 's', target: 'd' },
          { id: '2', source: 'd', target: 'e' },
        ],
      },
    });
    await ask('entity.save', { kind: 'workflows', value: wait });
    const t0 = performance.now();
    await finish(async () => {
      const started = await ask('workflow.start', { workflowId: wait.id, input: {} });
      setTimeout(() => engine.crash('runs'), 500);
      return started;
    });
    return `finished after ${Math.round(performance.now() - t0)} ms`;
  });
  await check('load test', async () => {
    const sample = (await ask('entity.list', { kind: 'loadTests' })).find((l) => l.id === 'smp-ld-mes') as LoadTest;
    // The sample wants 95 % within 200 ms. A slow PC may take longer without anything being broken, so
    // only a stall counts here. The rate, and that nothing is lost or doubled, count as before.
    const value = { ...sample, id: 'self-check-load', limits: { ...sample.limits, maxP95Ms: 1000 } };
    await ask('entity.save', { kind: 'loadTests', value });
    const run = await finish(() => ask('load.start', { loadTestId: value.id, environmentId: null }));
    const m = run.summary!.metrics!;
    return `${m.sent} messages, peak ${Math.round(m.peakRate!)}/s, p95 ${m.p95!.toFixed(1)} ms, lost ${m.lost}`;
  });
  await check('stream engine comes back', async () => {
    const state = async () => (await ask('monitor.now', null)).streams[0]?.state;
    await ask('pipeline.start', { pipelineId: 'smp-pl-cell' });
    while ((await state()) !== 'running') await new Promise((r) => setTimeout(r, 100));
    engine.crash('data');
    const t0 = performance.now();
    while ((await state()) === 'running' && performance.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
    while ((await state()) !== 'running') await new Promise((r) => setTimeout(r, 100));
    const ms = Math.round(performance.now() - t0);
    await ask('pipeline.stop', { pipelineId: 'smp-pl-cell', mode: 'stop' });
    return `running again after ${ms} ms`;
  });
  if (plan.plugin)
    await check('plugin', async () => {
      const { name, protocol } = await engine.call<PluginInfo>('installPlugin', plan.plugin);
      await ask('plugin.enable', { name, on: true });
      const channel = Channel.parse({
        id: 'plugin',
        systemId: 'self-check',
        name,
        protocol,
        virtualConfig: { port: 15_502 },
      });
      const { ok, message } = await ask('channel.test', { channel, binding: 'virtual', environmentId: null });
      if (!ok) throw new Error(message);
      return protocol;
    });
  // Nothing listens on port 1, so a driver that was packaged correctly gets as far as being refused.
  for (const [protocol, config] of Object.entries(NOBODY)) {
    await check(`driver ${protocol}`, async () => {
      const channel = Channel.parse({
        id: protocol,
        systemId: 'self-check',
        name: protocol,
        protocol,
        realConfig: { ...config, connectTimeoutMs: 3000 },
      });
      const { ok, message } = await ask('channel.test', { channel, binding: 'real', environmentId: null });
      if (
        ok ||
        !/refused|ECONNREFUSED|connect|NJS-\d+|timed? ?out/i.test(message) ||
        /cannot find|is not a/i.test(message)
      )
        throw new Error(message || 'Connected to nothing');
      return message.split('\n')[0]!.slice(0, 80);
    });
  }
  for (const { name, channel, secret } of plan.targets ?? []) {
    await check(`connect ${name}`, async () => {
      if (secret) {
        // Goes the same way as a password typed into the UI.
        const sealed = vault.seal(`self-check-${name}`, secret);
        if (sealed.ciphertext)
          await engine.call('saveSecret', { id: sealed.id, label: name, ciphertext: sealed.ciphertext });
        channel.realConfig = { ...channel.realConfig, password: { $secret: sealed.id } };
      }
      const r = await ask('channel.test', { channel, binding: 'real', environmentId: null });
      if (!r.ok) throw new Error(r.message);
      return `${Math.round(r.durationMs)} ms`;
    });
  }
  await engine.stop();
  return save(true) ? 0 : 1;
}
