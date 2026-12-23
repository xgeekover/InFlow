import type { HistogramData } from '../core/histogram.ts';
import type { ErrorCount } from '../core/tally.ts';
import type { EndpointSpec } from '../engine/endpoint-runtime.ts';
import type { WorkflowRequest } from '../engine/services.ts';
import type { FaultSpec, Pipeline, TraceMessage } from '../shared/model.ts';
import type { Token } from './progress.ts';

/** Everything a stream needs, prepared by the control plane: settings resolved, secrets in place. */
export interface PipelineJob {
  runId: string;
  pipeline: Pipeline;
  /** Connection of every source and output step, by step. */
  endpoints: Record<string, EndpointSpec>;
  /** Variables of the environment. */
  env: Record<string, string>;
  mappings: import('../shared/model.ts').Mapping[];
  /** File of this stream: inbox, positions and dead letters. */
  store: string;
  worker: number;
  /** Process again everything since this moment. */
  sinceTs: number | null;
}

export interface StreamEvent {
  payload: unknown;
  headers: Record<string, string>;
  address: string;
  key: string;
  /** Epoch milliseconds at which the source says that it happened. */
  ts: number;
  correlationId: string;
  /** `partition:position`, for messages to the user. */
  origin: string;
  /** Which connection it came from. Together with `origin` nothing else has the same name. */
  source: string;
  token: Token;
  traced: boolean;
  /** Set when it comes back from the dead letters. `failed` once it has ended there again. */
  dead?: { id: number; failed: boolean };
}
/** An event as it is kept with the dead letters. */
export type KeptEvent = Omit<StreamEvent, 'token' | 'traced' | 'dead'>;

export type StreamState = 'starting' | 'running' | 'waiting' | 'draining' | 'stopped' | 'failed';

export interface StreamCounters {
  read: number;
  delivered: number;
  filtered: number;
  duplicates: number;
  /** Put with the dead letters. */
  dead: number;
  retries: number;
  /** Could not be kept because everything was full. */
  dropped: number;
  reconnects: number;
}
export const NO_COUNTS: StreamCounters = {
  read: 0,
  delivered: 0,
  filtered: 0,
  duplicates: 0,
  dead: 0,
  retries: 0,
  dropped: 0,
  reconnects: 0,
};
export interface StreamStats {
  worker: number;
  state: StreamState;
  reason: string;
  /** Steps whose other side is away. */
  away: string[];
  counters: StreamCounters;
  /** Events waiting before each output, by step, with the deepest it has been. */
  queues: Record<string, { size: number; peak: number; limit: number }>;
  /** Read but not finished yet. */
  inFlight: number;
  /** Waiting at the source, by partition. */
  lag: Record<string, number>;
  /** From the time of the event to its delivery, since the last report. */
  latency: HistogramData;
  /** Share of time in which the thread was busy, 0 to 1. */
  busy: number;
  heapMb: number;
}

export interface StreamLink {
  stats(stats: StreamStats): void;
  trace(messages: TraceMessage[]): void;
  /** What went wrong since the last time. */
  errors(errors: ErrorCount[]): void;
  /** Resolves when the runs are accepted and on disk. */
  startWorkflows(requests: Omit<WorkflowRequest, 'wait'>[], signal: AbortSignal): Promise<void>;
}
export interface StreamFault {
  nodeId: string;
  /** `null` clears all faults of the step. */
  spec: FaultSpec | null;
}
