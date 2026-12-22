import type { ConfigRecord, FaultSpec, Side, TraceMessage } from '../shared/model.ts';

export interface ExecuteRequest {
  operation: string;
  address: string;
  params: ConfigRecord;
  headers: Record<string, string>;
  payload: unknown;
  correlationId: string;
  timeoutMs: number;
  /** Marks the messages of this request as part of a run, where several runs share a connection. */
  runId?: string;
}
export interface ExecuteResult {
  status: string;
  headers: Record<string, string>;
  payload: unknown;
  failed: boolean;
  durationMs: number;
}
export type EndpointState = 'closed' | 'opening' | 'open' | 'down' | 'crashed';

/** One connection. The engine cannot tell whether it runs inline or in a Worker. */
export interface EndpointHandle {
  readonly side: Side;
  open(): Promise<void>;
  close(): Promise<void>;
  execute(request: ExecuteRequest, signal: AbortSignal): Promise<ExecuteResult>;
  injectFault(spec: FaultSpec): Promise<void>;
  clearFaults(): Promise<void>;
}
export interface EndpointEvents {
  trace(messages: TraceMessage[]): void;
  state(state: EndpointState, reason: string): void;
}
/** Trace messages leave the endpoint without a run ID; the host adds it. */
export const NO_RUN = '';
