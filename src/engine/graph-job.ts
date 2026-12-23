import type { AdapterManifest } from '../core/port.ts';
import { renderPayload } from '../core/template.ts';
import type { Definitions, Environment, FaultSpec, Scenario, Side, StepResult, TraceMessage } from '../shared/model.ts';
import { AppError } from '../shared/rpc.ts';
import { ChannelPort } from './channel-port.ts';
import { Journal } from './journal.ts';
import { ScenarioRunner } from './runner.ts';
import type { Recorder, Services, StepRecord } from './services.ts';
import type { EndpointHandle, ExecuteRequest, ExecuteResult } from './types.ts';

/** Message bodies kept in memory for expect and verify steps. */
const MAX_JOURNAL_BYTES = 512 * 1024 * 1024;

/** What many runs of the same flow have in common. Sent to a Worker once. */
export interface FlowBundle {
  id: string;
  flow: Pick<Scenario, 'variables' | 'graph'>;
  environment: Environment;
  defs: Definitions;
  /** Manifests of the protocols in use. */
  manifests: AdapterManifest[];
  /** Real or simulated, by channel. */
  bindings: Record<string, 'real' | 'virtual'>;
  /** Template of the value handed back. Empty gives the last one. */
  output: string;
}
export interface GraphJob {
  runId: string;
  input: Record<string, unknown>;
  correlationId?: string;
  /** Present for runs that continue after a restart. */
  memory?: { records: [string, StepRecord][]; begun: string[] };
}
export interface JobResult {
  status: 'passed' | 'failed';
  error: string;
  output: unknown;
}

/** Everything a flow needs from the outside. The same calls work in one thread and across threads. */
export interface JobLink {
  execute(channelId: string, side: Side, request: ExecuteRequest, signal: AbortSignal): Promise<ExecuteResult>;
  /** `null` clears all faults. */
  fault(channelId: string, side: Side, spec: FaultSpec | null): Promise<void>;
  services: Services;
  /** `null` says that the step was begun. */
  record(key: string, record: StepRecord | null): Promise<void>;
  step(result: StepResult): void;
}

/** One run of a flow. Knows nothing about threads, storage or connections. */
export class GraphExecution {
  private readonly bundle: FlowBundle;
  private readonly job: GraphJob;
  private readonly link: JobLink;
  private readonly journal = new Journal();
  private readonly controller = new AbortController();
  private readonly signal: AbortSignal;

  constructor(bundle: FlowBundle, job: GraphJob, link: JobLink, signal: AbortSignal) {
    this.bundle = bundle;
    this.job = job;
    this.link = link;
    this.signal = AbortSignal.any([signal, this.controller.signal]);
  }

  add(messages: TraceMessage[]) {
    this.journal.add(messages);
    if (this.journal.bytes > MAX_JOURNAL_BYTES)
      this.controller.abort(new AppError('tooMuchData', 'The run received more than 512 MB of messages'));
  }

  async run(): Promise<JobResult> {
    const { bundle, job } = this;
    const ports = new Map<string, ChannelPort>();
    const recorder = this.recorder();
    const { status, error, scope, last } = await new ScenarioRunner({
      runId: job.runId,
      scenario: bundle.flow,
      input: job.input,
      ...(job.correlationId ? { correlationId: job.correlationId } : {}),
      services: this.link.services,
      ...(recorder ? { recorder } : {}),
      environment: bundle.environment,
      defs: bundle.defs,
      journal: this.journal,
      since: performance.timeOrigin + performance.now(),
      port: (id) => {
        let port = ports.get(id);
        if (!port) {
          port = this.port(id);
          ports.set(id, port);
        }
        return port;
      },
      onStep: (s) => this.link.step(s),
      signal: this.signal,
    }).run();
    const payload = (last as { payload?: unknown } | null)?.payload ?? last;
    return { status, error, output: bundle.output.trim() ? renderPayload(bundle.output, scope, true) : payload };
  }

  private port(channelId: string): ChannelPort {
    const channel = this.bundle.defs.channels.find((c) => c.id === channelId);
    if (!channel) throw new Error('The channel does not exist');
    const manifest = this.bundle.manifests.find((m) => m.protocol === channel.protocol);
    if (!manifest) throw new Error(`Unknown protocol: ${channel.protocol}`);
    const { link } = this;
    const handle = (side: Side): EndpointHandle => ({
      side,
      open: async () => {},
      close: async () => {},
      execute: (request, signal) => link.execute(channelId, side, request, signal),
      injectFault: (spec) => link.fault(channelId, side, spec),
      clearFaults: () => link.fault(channelId, side, null),
    });
    return new ChannelPort(channel, this.bundle.bindings[channelId] ?? 'virtual', manifest, async (side) =>
      handle(side),
    );
  }

  private recorder(): Recorder | undefined {
    const { memory } = this.job;
    if (!memory) return undefined;
    const records = new Map(memory.records);
    const begun = new Set(memory.begun);
    return {
      recall: (key) => records.get(key),
      interrupted: (key) => begun.has(key),
      begin: (key) => this.link.record(key, null),
      record: (key, record) => this.link.record(key, record),
    };
  }
}
