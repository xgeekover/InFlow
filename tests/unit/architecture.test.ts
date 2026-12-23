import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MANIFESTS } from '../../src/adapters/registry.ts';

const SRC = resolve(import.meta.dirname, '../../src');
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(p) ? [p] : [];
  });
}
/** Which folders each folder may import from. */
const ALLOWED: Record<string, string[]> = {
  shared: ['shared', 'core'],
  core: ['core', 'shared'],
  engine: ['engine', 'core', 'shared'],
  adapters: ['adapters', 'core', 'shared'],
  stream: ['stream', 'engine', 'core', 'shared'],
  sim: ['sim', 'engine', 'core', 'shared'],
  load: ['load', 'engine', 'core', 'shared'],
  host: ['host', 'stream', 'sim', 'load', 'engine', 'adapters', 'core', 'shared'],
  main: ['main', 'shared'],
  preload: ['preload', 'shared'],
  renderer: ['renderer', 'shared', 'core'],
};
const all = files(SRC).map((path) => ({
  name: relative(SRC, path).replaceAll('\\', '/'),
  text: readFileSync(path, 'utf8'),
  path,
}));

describe('dependency direction', () => {
  for (const [folder, allowed] of Object.entries(ALLOWED)) {
    it(`${folder} imports only ${allowed.join(', ')}`, () => {
      const bad: string[] = [];
      for (const f of all.filter((x) => x.name.startsWith(`${folder}/`))) {
        for (const m of f.text.matchAll(/(?:from|import)\s*\(?\s*'(\.[^']+)'/g)) {
          const target = relative(SRC, resolve(f.path, '..', m[1]!))
            .replaceAll('\\', '/')
            .split('/')[0]!;
          if (!allowed.includes(target)) bad.push(`${f.name} → ${m[1]}`);
        }
      }
      expect(bad).toEqual([]);
    });
  }
  it('nothing that is done for every message uses AbortSignal.any, which leaves a trace at the longer signal', () => {
    // Once per run or per question to the AI is fine.
    const once = ['engine/graph-job.ts', 'host/run-session.ts', 'host/ai/provider.ts'];
    const code = (text: string) => text.replaceAll(/^\s*(\*|\/\/|\/\*).*$/gm, '');
    expect(
      all.filter((f) => code(f.text).includes('AbortSignal.any') && !once.includes(f.name)).map((f) => f.name),
    ).toEqual([]);
  });
  it('core and engine use no driver and no Electron', () => {
    const bad = all
      .filter((f) => /^(core|engine)\//.test(f.name))
      .flatMap((f) =>
        [...f.text.matchAll(/from '([^.'][^']*)'/g)]
          .map((m) => m[1]!)
          .filter((m) => !m.startsWith('node:') && !['zod', 'iconv-lite'].includes(m))
          .map((m) => `${f.name} → ${m}`),
      );
    expect(bad).toEqual([]);
  });
  it('the engine and the UI do not know any protocol by name', () => {
    const names = new RegExp(`'(${MANIFESTS.map((m) => m.protocol).join('|')})'`);
    const bad = all.filter((f) => /^(core|engine|renderer)\//.test(f.name) && names.test(f.text)).map((f) => f.name);
    expect(bad).toEqual([]);
  });
});
