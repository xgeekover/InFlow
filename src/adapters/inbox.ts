/** Something that can be told to stop reading. */
export interface Pausable {
  pause(): unknown;
  resume(): unknown;
}

/**
 * As many messages may be on their way to the receiver, which gets them together when it saves
 * them, and together they may be as large.
 */
const MAX_PENDING = 256;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;

/** Counts what the receiver has not finished yet, and holds up whoever brings more than it can take. */
export class Pending {
  private count = 0;
  private bytes = 0;
  private held: (() => void)[] = [];

  get full(): boolean {
    return this.count >= MAX_PENDING || this.bytes >= MAX_PENDING_BYTES;
  }
  /** Counts a message until `work` is finished, however it ends. */
  track(size: number, work: Promise<unknown>) {
    this.count++;
    this.bytes += size;
    const done = () => {
      this.count--;
      this.bytes -= size;
      if (this.count <= MAX_PENDING / 2 && this.bytes <= MAX_PENDING_BYTES / 2)
        for (const go of this.held.splice(0)) go();
    };
    work.then(done, done);
  }
  /** Calls at once when there is room, and otherwise when there is again. */
  whenFree(go: () => void) {
    if (this.full) this.held.push(go);
    else go();
  }
}

/**
 * Hands messages on in order and stops reading from the connection while too many of them are
 * unfinished, so a slow receiver slows down the sender instead of filling the memory. What had
 * arrived together with the last one waits here, because pausing does not send it back.
 */
export class Paced {
  private readonly source: Pausable;
  private readonly take: (message: Buffer) => Promise<unknown>;
  private readonly pending = new Pending();
  private waiting: Buffer[] = [];
  private paused = false;

  constructor(source: Pausable, take: (message: Buffer) => Promise<unknown>) {
    this.source = source;
    this.take = take;
  }
  push(message: Buffer) {
    this.waiting.push(message);
    if (!this.paused) this.go();
  }
  private go() {
    let next = 0;
    // Whoever takes them says why one could not be kept. There is nobody here to tell.
    while (next < this.waiting.length && !this.pending.full) {
      const message = this.waiting[next++]!;
      this.pending.track(message.byteLength, this.take(message));
    }
    this.waiting = this.waiting.slice(next);
    if (!this.pending.full) {
      if (this.paused) this.source.resume();
      this.paused = false;
      return;
    }
    if (!this.paused) this.source.pause();
    this.paused = true;
    this.pending.whenFree(() => this.go());
  }
}
