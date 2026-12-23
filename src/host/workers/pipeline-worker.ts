import { loadFor } from '../../adapters/registry.ts';
import { PipelineRuntime } from '../../stream/pipeline.ts';
import type { PipelineJob, StreamFault } from '../../stream/types.ts';
import { serveJob } from './job-worker.ts';

serveJob<PipelineJob>((job, port) => {
  const runtime = new PipelineRuntime(
    // Going back in time happened with the first start; now the saved position counts.
    port.again ? { ...job, sinceTs: null } : job,
    {
      stats: (s) => port.report('stats', s),
      trace: (messages) => port.report('trace', messages),
      errors: (errors) => port.report('errors', { worker: job.worker, errors }),
      startWorkflows: (requests, signal) => port.ask('startWorkflows', requests, signal),
    },
    loadFor,
  );
  void runtime.ended.then((reason) => port.report('failed', reason));
  return {
    start: () => runtime.open(),
    begin: () => runtime.begin(),
    stop: ({ mode, timeoutMs }: { mode: 'stop' | 'drain'; timeoutMs: number }) => runtime.stop(mode, timeoutMs),
    fault: (f: StreamFault) => runtime.inject(f),
    idle: ({ timeoutMs }: { timeoutMs: number }) => runtime.idle(timeoutMs),
    stats: () => runtime.now(),
  };
});
