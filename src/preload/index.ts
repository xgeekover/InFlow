import { contextBridge, ipcRenderer } from 'electron';
import type { EventName, InFlowApi } from '../shared/ipc.ts';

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

const api: InFlowApi = {
  invoke: (name, input) => ipcRenderer.invoke('inflow', name, input ?? null),
  on: (name, listener) => {
    if (!EVENTS.includes(name)) throw new Error('Unknown event');
    const handler = (_event: unknown, data: Parameters<typeof listener>[0]) => listener(data);
    ipcRenderer.on(`inflow:${name}`, handler);
    return () => {
      ipcRenderer.off(`inflow:${name}`, handler);
    };
  },
};
contextBridge.exposeInMainWorld('inflow', api);
