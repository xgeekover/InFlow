import { Worker } from 'node:worker_threads';
import type { EndpointSpec } from '../engine/endpoint-runtime.ts';
import type { EndpointEvents, EndpointHandle, EndpointState, ExecuteRequest, ExecuteResult } from '../engine/types.ts';
import type { FaultSpec, Side, TraceMessage } from '../shared/model.ts';
import { Rpc } from '../shared/rpc.ts';
import { workerUrl } from './worker-path.ts';

const CLOSE_TIMEOUT = 5000;
const FAULT_TIMEOUT = 5000;

/** The host's side of an endpoint that lives in a Worker. */
export class WorkerEndpoint implements EndpointHandle {
  readonly side: Side;
  private readonly spec: EndpointSpec;
  private readonly events: EndpointEvents;
  private worker: Worker | null = null;
  private rpc: Rpc | null = null;

  constructor(spec: EndpointSpec, events: EndpointEvents) {
    this.spec = spec;
    this.side = spec.side;
    this.events = events;
  }

  async open(): Promise<void> {
    const worker = new Worker(workerUrl('endpoint-worker'), {
      workerData: this.spec,
      name: `${this.spec.channel.protocol}:${this.side}`,
      // Drivers log to the console; the host decides what is worth showing.
      stdout: true,
      stderr: true,
    });
    const rpc = new Rpc(worker);
    this.worker = worker;
    this.rpc = rpc;
    worker.on('message', (m) => rpc.receive(m));
    rpc.on<TraceMessage[]>('trace', (m) => this.events.trace(m));
    rpc.on<{ state: EndpointState; reason: string }>('state', (s) => this.events.state(s.state, s.reason));
    const crashed = (reason: string) => {
      if (this.worker !== worker) return;
      this.worker = null;
      rpc.close(new Error(`The connection stopped unexpectedly: ${reason}`));
      this.events.state('crashed', reason);
    };
    worker.on('error', (e) => crashed((e as Error).message));
    worker.on('exit', (code) => crashed(`exit code ${code}`));
    try {
      await rpc.call('open');
    } catch (e) {
      await this.stop();
      throw e;
    }
  }

  async close(): Promise<void> {
    if (!this.worker) return;
    // A driver that hangs while closing must not keep the run from finishing.
    await this.rpc?.call('close', null, AbortSignal.timeout(CLOSE_TIMEOUT)).catch(() => {});
    await this.stop();
  }
  private async stop() {
    const worker = this.worker;
    this.worker = null;
    this.rpc?.close(new Error('The connection is closed'));
    await worker?.terminate();
  }

  private get live(): Rpc {
    if (!this.worker || !this.rpc) throw new Error('The connection is not open');
    return this.rpc;
  }
  async execute(request: ExecuteRequest, signal: AbortSignal): Promise<ExecuteResult> {
    return this.live.call('execute', request, signal);
  }
  async injectFault(spec: FaultSpec): Promise<void> {
    await this.live.call('injectFault', spec, AbortSignal.timeout(FAULT_TIMEOUT));
  }
  async clearFaults(): Promise<void> {
    await this.live.call('clearFaults', null, AbortSignal.timeout(FAULT_TIMEOUT));
  }
}
