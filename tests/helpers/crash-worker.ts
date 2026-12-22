import { serveJob } from '../../src/host/workers/job-worker.ts';

export interface CrashJob {
  /** In which part of its life the Worker dies. */
  at: 'never' | 'begin' | 'laterBegin';
}
/** A Worker that dies when a test wants it to. */
serveJob<CrashJob>((job, port) => {
  return {
    start: async () => port.report('start', null),
    begin: async () => {
      if (job.at === 'begin' || (job.at === 'laterBegin' && port.again)) process.exit(1);
    },
    stop: async () => ({ complete: true }),
  };
});
