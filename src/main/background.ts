import { join } from 'node:path';
import { app, Menu, nativeImage, Tray } from 'electron';
import type { Settings } from '../shared/ipc.ts';
import type { EngineProcess } from './engine-process.ts';

/** Keeps schedules and streams going without a window, when the user has asked for that. */
export class Background {
  private wanted = false;
  private tray: Tray | null = null;
  private readonly open: () => void;

  constructor(engine: EngineProcess, open: () => void) {
    this.open = open;
    const look = () =>
      engine
        .call<Settings>('request', { name: 'settings.get', input: null })
        .then((s) => this.set(s.background))
        .catch(() => {});
    engine.onEvent((name, data) => {
      if (name === 'host.status' && (data as { state: string }).state === 'ready') void look();
      else if (name === 'settings.changed') this.set((data as Settings).background);
    });
  }
  private set(wanted: boolean) {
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
      const ko = app.getLocale().startsWith('ko');
      this.tray.setToolTip('FlowCraft');
      this.tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: ko ? '열기' : 'Open', click: this.open },
          { type: 'separator' },
          { label: ko ? '종료' : 'Quit', click: () => app.quit() },
        ]),
      );
      this.tray.on('click', this.open);
    }
  }
  /** Without an icon nobody could find the app again, so it does not stay. */
  keepRunning(): boolean {
    return this.wanted && this.tray !== null;
  }
}
