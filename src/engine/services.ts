import type { FaultSpec, NodeData } from '../shared/model.ts';

/** What a step may ask for beyond messages. The engine does not know who carries it out. */
export interface Services {
  /** All templates are already filled in; `content` is the value to write. */
  file(request: FileRequest, signal: AbortSignal): Promise<unknown>;
  workflow(request: WorkflowRequest, signal: AbortSignal): Promise<WorkflowOutcome>;
  pipeline(request: PipelineRequest, signal: AbortSignal): Promise<Record<string, unknown>>;
  line(request: LineRequest, signal: AbortSignal): Promise<Record<string, unknown>>;
  load(request: { loadTestId: string }, signal: AbortSignal): Promise<Record<string, unknown>>;
}
export type FileRequest = Pick<
  NodeData<'file'>,
  'operation' | 'format' | 'path' | 'target' | 'delimiter' | 'header' | 'encoding'
> & { content?: unknown };
export interface WorkflowRequest {
  workflowId: string;
  input: Record<string, unknown>;
  wait: boolean;
  correlationId: string;
  /** The same step asks with the same key, so a repeated step finds the run it already started. */
  requestKey: string;
}
export interface WorkflowOutcome {
  runId: string;
  status: string;
  output: unknown;
  error: string;
}
export interface PipelineRequest {
  pipelineId: string;
  action: NodeData<'pipeline'>['action'];
  targetNodeId: string;
  spec: FaultSpec | null;
  timeoutMs: number;
}
export interface LineRequest {
  lineId: string;
  action: NodeData<'line'>['action'];
  timeoutMs: number;
}

const missing = (what: string) => () => Promise.reject(new Error(`${what} is not available here`));
export const NO_SERVICES: Services = {
  file: missing('Files'),
  workflow: missing('Workflows'),
  pipeline: missing('Pipelines'),
  line: missing('Lines'),
  load: missing('Load tests'),
};

/** What one finished step left behind. Enough to go past it again without doing it again. */
export interface StepRecord {
  last?: unknown;
  vars?: Record<string, unknown>;
  /** Decisions: which way a condition went, what a loop goes over. */
  note?: unknown;
  via?: 'out' | 'error';
  failed?: boolean;
}
/** Memory of a run that survives a restart. */
export interface Recorder {
  recall(key: string): StepRecord | undefined;
  /** The step was begun before and never finished. */
  interrupted(key: string): boolean;
  begin(key: string): Promise<void>;
  /** Resolves when the record is on disk. */
  record(key: string, record: StepRecord): Promise<void>;
}
