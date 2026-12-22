import { parentPort, workerData } from 'node:worker_threads';
import { loadAdapter } from '../../adapters/registry.ts';
import { EndpointRuntime, type EndpointSpec } from '../../engine/endpoint-runtime.ts';
import type { ExecuteRequest } from '../../engine/types.ts';
import type { FaultSpec, TraceMessage } from '../../shared/model.ts';
import { Rpc } from '../../shared/rpc.ts';

/** Owns one connection. A driver that crashes takes down this thread and nothing else. */
const spec = workerData as EndpointSpec;
const port = parentPort!;

const FLUSH_MS = 10;
const FLUSH_SIZE = 256;
let batch: TraceMessage[] = [];
let timer: NodeJS.Timeout | null = null;
function flush() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (batch.length === 0) return;
  const messages = batch;
  batch = [];
  rpc.emit('trace', messages);
}

let runtime: EndpointRuntime | null = null;
const rpc = new Rpc(port, {
  open: async () => {
    const adapter = await loadAdapter(spec.channel.protocol);
    runtime = new EndpointRuntime(spec, adapter, {
      trace: (messages) => {
        batch.push(...messages);
        if (batch.length >= FLUSH_SIZE) flush();
        else timer ??= setTimeout(flush, FLUSH_MS);
      },
      state: (state, reason) => rpc.emit('state', { state, reason }),
    });
    await runtime.open();
  },
  close: async () => {
    await runtime?.close();
    flush();
  },
  execute: async (request: ExecuteRequest, signal: AbortSignal) => {
    const result = await runtime!.execute(request, signal);
    // The trace has to reach the journal before the step that caused it is reported as done.
    flush();
    return result;
  },
  injectFault: (fault: FaultSpec) => runtime!.injectFault(fault),
  clearFaults: () => runtime!.clearFaults(),
});
port.on('message', (m) => rpc.receive(m));
