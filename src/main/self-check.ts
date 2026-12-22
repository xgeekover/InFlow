import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { app } from 'electron';
import type { Events, RequestName, Responses } from '../shared/ipc.ts';
import { Channel } from '../shared/model.ts';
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
  targets?: { name: string; channel: Channel; secret?: string }[];
}

const LOGIN = { host: '127.0.0.1', port: 1, user: 'x', database: 'x' };
const NOBODY = {
  mqtt: { url: 'mqtt://127.0.0.1:1' },
  kafka: { brokers: '127.0.0.1:1' },
  postgresql: LOGIN,
  mariadb: LOGIN,
  mssql: LOGIN,
  oracle: { ...LOGIN, service: 'NOBODY' },
};

/**
 * Proves that this very build works on this very PC: engine process, Workers, database, every
 * driver, and a whole scenario. `--self-check=<plan.json>` runs it without opening a window.
 */
export async function runSelfCheck(engine: EngineProcess, vault: SecretVault, planFile: string): Promise<number> {
  const plan = JSON.parse(readFileSync(planFile, 'utf8')) as Plan;
  const results: CheckResult[] = [];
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
  for (const id of ['smp-sc-flow', 'smp-sc-fault']) {
    await check(`scenario ${id}`, async () => {
      await ask('sample.install', null);
      const finished = new Promise<Events['run.finished']>((resolve) => {
        const off = engine.onEvent((name, data) => {
          if (name !== 'run.finished') return;
          off();
          resolve(data as Events['run.finished']);
        });
      });
      await ask('run.start', { scenarioId: id, environmentId: 'smp-env-sim' });
      const { status, error, runId } = await finished;
      if (status !== 'passed') throw new Error(error);
      const { run } = await ask('run.get', { runId });
      for (const format of ['html', 'xlsx']) {
        const path = `${plan.out}.${id}.${format}`;
        await engine.call('exportReport', { runId, format, language: 'ko', path });
        if (!readFileSync(path).includes(format === 'html' ? run.scenarioName : 'xl/worksheets/sheet4.xml'))
          throw new Error(`The ${format} report is not complete`);
      }
      return `${run.summary!.steps.passed} steps, ${run.summary!.messages} messages`;
    });
  }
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
  const ok = results.every((r) => r.ok);
  mkdirSync(dirname(plan.out), { recursive: true });
  writeFileSync(
    plan.out,
    JSON.stringify(
      {
        ok,
        version: app.getVersion(),
        packaged: app.isPackaged,
        platform: process.platform,
        arch: process.arch,
        results,
        ...(ok ? {} : { log: engine.log.join('') }),
      },
      null,
      2,
    ),
  );
  return ok ? 0 : 1;
}
