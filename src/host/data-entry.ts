import { Rpc } from '../shared/rpc.ts';
import { DataPlane } from './data-plane.ts';

/**
 * Entry of the data process: streams, lines and load tests. It is apart from the engine, so that
 * even a full processor or a crash here leaves workflows, storage and the window alone.
 */
let rpc: Rpc | null = null;

const plane = new DataPlane({
  report: (id, name, data) => rpc?.emit('report', { id, name, data }),
  state: (id, state, reason, restarts) => rpc?.emit('state', { id, state, reason, restarts }),
  ask: (id, method, params, signal) =>
    rpc ? rpc.call('ask', { id, method, params }, signal) : Promise.reject(new Error('Not connected')),
});

process.parentPort.on('message', (e) => {
  const [port] = e.ports;
  if (!port) return;
  rpc = new Rpc(port, plane.handlers);
  const own = rpc;
  port.on('message', (m) => own.receive(m.data));
  port.start();
});
