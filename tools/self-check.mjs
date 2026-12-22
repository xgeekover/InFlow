// Runs the packaged app's own check and prints the result.
//   node tools/self-check.mjs [path to executable] [--servers] [--unpacked]
// --servers also connects to the servers of tools/local-env from inside the packaged app.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const root = resolve(import.meta.dirname, '..');

function findExecutable() {
  const dist = join(root, 'dist');
  const first = (dir, test) => readdirSync(dir).find(test);
  if (process.platform === 'win32')
    return join(
      dist,
      'win-unpacked',
      first(join(dist, 'win-unpacked'), (f) => /Workbench\.exe$/.test(f)),
    );
  if (process.platform === 'darwin') {
    const folder = first(dist, (f) => /^mac/.test(f) && existsSync(join(dist, f, 'MES Integration Workbench.app')));
    return join(dist, folder, 'MES Integration Workbench.app', 'Contents', 'MacOS', 'MES Integration Workbench');
  }
  return join(dist, 'linux-unpacked', 'mes-integration-workbench');
}

const PW = 'wb_test_Pw1';
const host = process.env.WB_HOST ?? '127.0.0.1';
const target = (name, protocol, realConfig, secret) => ({
  name,
  secret,
  channel: {
    id: name,
    systemId: 'self-check',
    name,
    protocol,
    realConfig,
    virtualConfig: null,
    codec: { format: 'json', schemaId: null, encoding: 'utf8' },
    correlation: { source: 'none', key: '' },
    behavior: { rules: [], generators: [], initialState: {} },
  },
});
const servers = [
  target('kafka', 'kafka', { brokers: `${host}:9092` }),
  target('mqtt', 'mqtt', { url: `mqtt://${host}:1883` }),
  target('postgresql', 'postgresql', { host, database: 'workbench', user: 'postgres' }, PW),
  target('mariadb', 'mariadb', { host, database: 'workbench', user: 'root' }, PW),
  target('mssql', 'mssql', { host, database: 'master', user: 'sa', tlsVerify: false }, PW),
  target('oracle', 'oracle', { host, service: 'FREEPDB1', user: 'system' }, PW),
];

const dir = mkdtempSync(join(tmpdir(), 'wb-check-'));
const plan = join(dir, 'plan.json');
const out = join(dir, 'result.json');
writeFileSync(plan, JSON.stringify({ out, targets: flags.has('--servers') ? servers : [] }));

const unpacked = flags.has('--unpacked');
const executable = unpacked
  ? createRequire(import.meta.url)('electron')
  : (args.find((a) => !a.startsWith('--')) ?? findExecutable());
const appArgs = [...(unpacked ? [root] : []), `--self-check=${plan}`, `--data-dir=${join(dir, 'data')}`];
// Containers have no user namespaces for Chromium's sandbox; desktops do.
if (process.platform === 'linux' && (process.getuid?.() === 0 || process.env.CI)) appArgs.push('--no-sandbox');
const needsDisplay = process.platform === 'linux' && !process.env.DISPLAY;
const child = needsDisplay ? spawn('xvfb-run', ['-a', executable, ...appArgs]) : spawn(executable, appArgs);
let output = '';
child.stdout.on('data', (d) => (output += d));
child.stderr.on('data', (d) => (output += d));
const timer = setTimeout(() => child.kill('SIGKILL'), 240_000);
child.on('exit', (code) => {
  clearTimeout(timer);
  if (!existsSync(out)) {
    console.error(`The app ended with code ${code} and wrote no result.\n${output.slice(-4000)}`);
    process.exit(1);
  }
  const result = JSON.parse(readFileSync(out, 'utf8'));
  console.log(`${result.platform}-${result.arch} packaged=${result.packaged} version=${result.version}`);
  for (const r of result.results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  ${r.ms} ms  ${r.note}`);
  if (!result.ok) console.error(result.log?.slice(-4000));
  process.exit(result.ok ? 0 : 1);
});
