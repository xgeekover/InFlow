import { parentPort, workerData } from 'node:worker_threads';
import { type Handler, Rpc } from '../../shared/rpc.ts';

/** What every Worker of the data process has in common. */
export function serveJob<T>(
  make: (
    data: T,
    port: {
      /** Started again after a crash. */
      again: boolean;
      report(name: string, data: unknown): void;
      ask<R>(method: string, params: unknown, signal?: AbortSignal): Promise<R>;
    },
  ) => { start(): Promise<void>; stop(params: never): Promise<unknown> } & Record<string, Handler>,
) {
  const port = parentPort!;
  const { data, again } = workerData as { data: T; again: boolean };
  let rpc!: Rpc;
  const handlers = make(data, {
    again,
    report: (name, value) => rpc.emit('report', { name, data: value }),
    ask: (method, params, signal) => rpc.call('ask', { method, params }, signal),
  });
  rpc = new Rpc(port, { begin: () => null, ...handlers });
  port.on('message', (m) => rpc.receive(m));
}
