import { contextBridge, ipcRenderer } from 'electron';
import type { EventName, InLoopApi } from '../shared/ipc.ts';

// Written out here because a sandboxed preload cannot load other modules.
const EVENTS: EventName[] = [
  'run.progress',
  'run.finished',
  'endpoint.status',
  'host.status',
  'workflow.schedule',
  'pipeline.problem',
  'monitor',
  'settings.changed',
];

const api: InLoopApi = {
  invoke: (name, input) => ipcRenderer.invoke('inloop', name, input ?? null),
  on: (name, listener) => {
    if (!EVENTS.includes(name)) throw new Error('Unknown event');
    const handler = (_event: unknown, data: Parameters<typeof listener>[0]) => listener(data);
    ipcRenderer.on(`inloop:${name}`, handler);
    return () => {
      ipcRenderer.off(`inloop:${name}`, handler);
    };
  },
};
contextBridge.exposeInMainWorld('inloop', api);
