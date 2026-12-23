import { join } from 'node:path';
import { app, Menu, nativeImage, Tray } from 'electron';
import type { Language } from '../shared/ipc.ts';
import type { EngineProcess } from './engine-process.ts';
import { followSettings } from './follow-settings.ts';

/** Keeps schedules and streams going without a window, when the user has asked for that. */
export class Background {
  private wanted = false;
  private tray: Tray | null = null;
  private readonly open: () => void;

  constructor(engine: EngineProcess, open: () => void) {
    this.open = open;
    followSettings(engine, (s) => this.set(s.background, s.language));
  }
  private set(wanted: boolean, language: Language) {
    this.wanted = wanted;
    if (!wanted) {
      this.tray?.destroy();
      this.tray = null;
    } else if (!this.tray) {
      const icon = nativeImage.createFromPath(join(import.meta.dirname, '../../build/icon.png'));
      try {
        this.tray = new Tray(icon.resize({ width: 18, height: 18 }));
      } catch {
        // Some Linux desktops have no such place. The app then ends with its window.
        return;
      }
      this.tray.setToolTip('InFlow');
      this.tray.on('click', this.open);
    }
    const ko = language === 'ko';
    this.tray?.setContextMenu(
      Menu.buildFromTemplate([
        { label: ko ? '열기' : 'Open', click: this.open },
        { type: 'separator' },
        { label: ko ? '종료' : 'Quit', click: () => app.quit() },
      ]),
    );
  }
  /** Without an icon nobody could find the app again, so it does not stay. */
  keepRunning(): boolean {
    return this.wanted && this.tray !== null;
  }
}
