/** Something that can be told to stop reading. */
export interface Pausable {
  pause(): unknown;
  resume(): unknown;
}
/** A message that has arrived, and what hands it to the receiver. */
interface Waiting {
  size: number;
  take(): Promise<unknown>;
}
export interface Connection {
  /** Hands a message on, at once or as soon as those before it leave room. */
  push(size: number, take: () => Promise<unknown>): void;
  /** Nothing more will come. What has arrived is still handed on. */
  leave(): void;
}

/**
 * As many messages may be on their way to the receiver, which gets them together when it saves
 * them, and together they may be as large. For all connections of an endpoint, however many.
 */
const MAX_PENDING = 256;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;

/**
 * Hands messages on, those of one connection in order, and stops reading from every connection while
 * too many are unfinished, so a slow receiver slows down the senders instead of filling the memory.
 * What had arrived together with the last one waits here, because pausing does not send it back.
 */
export class Inflow {
  private readonly lines = new Set<{ source: Pausable | null; waiting: Waiting[] }>();
  private count = 0;
  private bytes = 0;
  private paused = false;
  private readonly empty: (() => void)[] = [];

  join(source: Pausable): Connection {
    const line: { source: Pausable | null; waiting: Waiting[] } = { source, waiting: [] };
    this.lines.add(line);
    if (this.paused) source.pause();
    return {
      push: (size, take) => {
        line.waiting.push({ size, take });
        // Again, because a library may still have a message after the connection has gone.
        this.lines.add(line);
        if (!this.paused) this.go();
      },
      leave: () => {
        line.source = null;
        if (line.waiting.length === 0) this.lines.delete(line);
      },
    };
  }
  /** Resolves when everything that has arrived was handed on and is finished. */
  async drained(): Promise<void> {
    if (this.count > 0 || this.waiting) await new Promise<void>((resolve) => this.empty.push(resolve));
  }

  private get waiting(): boolean {
    for (const line of this.lines) if (line.waiting.length > 0) return true;
    return false;
  }
  private get full(): boolean {
    return this.count >= MAX_PENDING || this.bytes >= MAX_PENDING_BYTES;
  }
  private go() {
    // One of each in turn, so a connection that brings a lot does not keep the others waiting.
    for (let some = true; some && !this.full; ) {
      some = false;
      for (const line of this.lines) {
        if (this.full) break;
        const next = line.waiting.shift();
        if (line.source === null && line.waiting.length === 0) this.lines.delete(line);
        if (!next) continue;
        some = true;
        this.hand(next);
      }
    }
    if (this.full === this.paused) return;
    this.paused = this.full;
    for (const { source } of this.lines) {
      if (this.paused) source?.pause();
      else source?.resume();
    }
  }
  private hand({ size, take }: Waiting) {
    this.count++;
    this.bytes += size;
    const done = () => {
      this.count--;
      this.bytes -= size;
      if (this.paused && this.count <= MAX_PENDING / 2 && this.bytes <= MAX_PENDING_BYTES / 2) this.go();
      if (this.count === 0 && !this.waiting) for (const r of this.empty.splice(0)) r();
    };
    // Whoever takes it says why it could not be kept. There is nobody here to tell.
    take().then(done, done);
  }
}
