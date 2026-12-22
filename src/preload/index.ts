import { contextBridge, ipcRenderer } from 'electron';
import type { EventName, WorkbenchApi } from '../shared/ipc.ts';

// Written out here because a sandboxed preload cannot load other modules.
const EVENTS: EventName[] = ['run.progress', 'run.finished', 'endpoint.status', 'host.status'];

const api: WorkbenchApi = {
  invoke: (name, input) => ipcRenderer.invoke('workbench', name, input ?? null),
  on: (name, listener) => {
    if (!EVENTS.includes(name)) throw new Error('Unknown event');
    const handler = (_event: unknown, data: Parameters<typeof listener>[0]) => listener(data);
    ipcRenderer.on(`workbench:${name}`, handler);
    return () => {
      ipcRenderer.off(`workbench:${name}`, handler);
    };
  },
};
contextBridge.exposeInMainWorld('workbench', api);
