/**
 * Request and reply over a stream that has no message IDs. Only one request is outstanding at a
 * time. When a request gives up, its reply may still arrive and would look like the answer to the
 * next one, so the connection is renewed before that next request is sent.
 */
export class Exchange<T> {
  private waiting: { resolve: (value: T) => void; reject: (e: Error) => void } | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private stale = false;
  private readonly renew: () => Promise<void>;

  constructor(renew: () => Promise<void>) {
    this.renew = renew;
  }

  /** Returns true when the message was the awaited reply. */
  offer(message: T): boolean {
    if (!this.waiting) return false;
    const { resolve } = this.waiting;
    this.waiting = null;
    resolve(message);
    return true;
  }
  fail(reason: string) {
    this.waiting?.reject(new Error(reason));
    this.waiting = null;
  }
  request(send: () => Promise<void>, signal: AbortSignal): Promise<T> {
    const run = async () => {
      signal.throwIfAborted();
      if (this.stale) {
        await this.renew();
        this.stale = false;
        signal.throwIfAborted();
      }
      const reply = new Promise<T>((resolve, reject) => {
        this.waiting = { resolve, reject };
      });
      const onAbort = () => {
        this.waiting = null;
        this.stale = true;
        rejectAborted(signal.reason);
      };
      let rejectAborted!: (e: unknown) => void;
      const aborted = new Promise<never>((_, reject) => {
        rejectAborted = reject;
      });
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        reply.catch(() => {});
        await send();
        return await Promise.race([reply, aborted]);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => {});
    return result;
  }
}
