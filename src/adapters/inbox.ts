/** Something that can be told to stop reading. */
export interface Pausable {
  pause(): unknown;
  resume(): unknown;
}

/** As many messages may be on their way to the receiver, which gets them together when it saves them. */
const MAX_PENDING = 256;

/** Counts what the receiver has not finished yet, and holds up whoever brings more than it can take. */
export class Pending {
  private count = 0;
  private held: (() => void)[] = [];

  add() {
    this.count++;
  }
  done() {
    if (--this.count <= MAX_PENDING / 2) for (const go of this.held.splice(0)) go();
  }
  /** Calls at once when there is room, and otherwise when there is again. */
  whenFree(go: () => void) {
    if (this.count < MAX_PENDING) go();
    else this.held.push(go);
  }
}

/**
 * Hands messages on in order and stops reading from the connection while too many of them are
 * unfinished, so a slow receiver slows down the sender instead of filling the memory.
 */
export class Paced<T> {
  private readonly source: Pausable;
  private readonly take: (message: T) => Promise<unknown>;
  private readonly pending = new Pending();
  private paused = false;

  constructor(source: Pausable, take: (message: T) => Promise<unknown>) {
    this.source = source;
    this.take = take;
  }
  push(message: T) {
    this.pending.add();
    // Whoever takes them says why one could not be kept. There is nobody here to tell.
    this.take(message)
      .catch(() => {})
      .finally(() => this.pending.done());
    let free = false;
    this.pending.whenFree(() => {
      free = true;
      if (!this.paused) return;
      this.paused = false;
      this.source.resume();
    });
    if (free || this.paused) return;
    this.paused = true;
    this.source.pause();
  }
}
