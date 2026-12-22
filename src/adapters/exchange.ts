/**
 * Request and reply over a stream that has no message IDs. Only one request is outstanding at a
 * time, so a reply can never be paired with the wrong request.
 */
export class Exchange<T> {
  private waiting: { resolve: (value: T) => void; reject: (e: Error) => void } | null = null;
  private tail: Promise<unknown> = Promise.resolve();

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
      const reply = new Promise<T>((resolve, reject) => {
        this.waiting = { resolve, reject };
      });
      const onAbort = () => {
        this.waiting = null;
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
