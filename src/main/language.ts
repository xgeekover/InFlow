import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import { Language } from '../shared/ipc.ts';

/** Written by the Windows installer (build/installer.nsh): the language that was chosen there. */
const CHOSEN = 'first-language';

/** For an app that was never started before: what the installer was told, or else the language of the PC. */
export function firstLanguage(): Language {
  try {
    const chosen = Language.safeParse(readFileSync(join(process.resourcesPath, CHOSEN), 'utf8').trim());
    if (chosen.success) return chosen.data;
  } catch {
    // Every other package has no installer that could ask.
  }
  return app.getLocale().startsWith('ko') ? 'ko' : 'en';
}

let current: Language | null = null;
export function setLanguage(language: Language): void {
  current = language;
}
/** For the few texts that Main shows itself. Before the settings are known they follow a first start. */
export const inKorean = (): boolean => (current ?? firstLanguage()) === 'ko';
