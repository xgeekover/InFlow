import type { Settings } from '../shared/ipc.ts';
import type { EngineProcess } from './engine-process.ts';

/** Main has no settings of its own: it asks the engine once that is ready, and hears of changes. */
export function followSettings(engine: EngineProcess, apply: (settings: Settings) => void): void {
  engine.onEvent((name, data) => {
    if (name === 'settings.changed') apply(data as Settings);
    else if (name === 'host.status' && (data as { state: string }).state === 'ready')
      void engine
        .call<Settings>('request', { name: 'settings.get', input: null })
        .then(apply)
        .catch(() => {});
  });
}
