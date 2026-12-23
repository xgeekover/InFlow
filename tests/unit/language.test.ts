import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { firstLanguage, inKorean, setLanguage } from '../../src/main/language.ts';

const os = vi.hoisted(() => ({ locale: 'ko' }));
vi.mock('electron', () => ({ app: { getLocale: () => os.locale } }));

describe('the language of a first start', () => {
  const before = process.resourcesPath;
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lang-'));
    Object.assign(process, { resourcesPath: dir });
  });
  afterEach(() => {
    Object.assign(process, { resourcesPath: before });
    rmSync(dir, { recursive: true });
  });

  it('is what the installer was told, whatever the PC speaks', () => {
    // The name that build/installer.nsh writes.
    writeFileSync(join(dir, 'first-language'), 'en');
    os.locale = 'ko';
    expect(firstLanguage()).toBe('en');
    writeFileSync(join(dir, 'first-language'), 'ko');
    os.locale = 'en-US';
    expect(firstLanguage()).toBe('ko');
  });
  it('is that of the PC without an installer or with a broken file', () => {
    os.locale = 'ko-KR';
    expect(firstLanguage()).toBe('ko');
    os.locale = 'de';
    expect(firstLanguage()).toBe('en');
    writeFileSync(join(dir, 'first-language'), '../../etc');
    expect(firstLanguage()).toBe('en');
  });
  it('gives way to the settings as soon as they are known', () => {
    os.locale = 'en-US';
    expect(inKorean()).toBe(false);
    setLanguage('ko');
    expect(inKorean()).toBe(true);
  });
});
