/** Something that can be told to stop reading. */
export interface Pausable {
  pause(): unknown;
  resume(): unknown;
}

/**
 * Hands messages on one after the other and stops reading from the connection meanwhile, so a slow
 * receiver slows down the sender instead of filling the memory.
 */
export class OneAtATime<T> {
  private readonly source: Pausable;
  private readonly take: (message: T) => Promise<unknown>;
  private readonly waiting: T[] = [];
  private busy = false;

  constructor(source: Pausable, take: (message: T) => Promise<unknown>) {
    this.source = source;
    this.take = take;
  }
  push(message: T) {
    this.waiting.push(message);
    if (this.busy) return;
    this.busy = true;
    this.source.pause();
    void this.drain();
  }
  private async drain() {
    // `receive` answers with an error instead of throwing, so nothing can stop this loop.
    while (this.waiting.length > 0) await this.take(this.waiting.shift()!).catch(() => {});
    this.busy = false;
    this.source.resume();
  }
}
