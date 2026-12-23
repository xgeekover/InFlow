/**
 * Never holds more than `limit` items. Whoever puts something into a full queue waits, and that is
 * how a slow output slows down everything before it, back to the sender.
 */
export class BoundedQueue<T> {
  readonly limit: number;
  private items: T[] = [];
  private head = 0;
  private readonly putters: (() => void)[] = [];
  private readonly takers: (() => void)[] = [];
  private closed = false;
  /** Places promised to those who were woken but have not put anything in yet. */
  private promised = 0;
  /** The deepest the queue has ever been. */
  peak = 0;

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
  }
  get size(): number {
    return this.items.length - this.head;
  }

  /** True when the item went in at once; otherwise a promise that resolves when it did. */
  put(item: T): true | Promise<void> {
    if (this.size + this.promised < this.limit && this.putters.length === 0) {
      this.add(item);
      return true;
    }
    return this.wait(item);
  }
  private async wait(item: T): Promise<void> {
    // Woken one at a time and in order, so nobody overtakes and the limit holds.
    await new Promise<void>((resolve) => this.putters.push(resolve));
    if (this.closed) throw new Error('The queue is closed');
    this.promised--;
    this.add(item);
  }
  private add(item: T) {
    this.items.push(item);
    if (this.size > this.peak) this.peak = this.size;
    this.takers.shift()?.();
  }

  /** Up to `max` items. Waits for the first one, then `lingerMs` for more. Empty when the queue was closed. */
  async take(max: number, lingerMs = 0): Promise<T[]> {
    while (this.size === 0) {
      if (this.closed) return [];
      await new Promise<void>((resolve) => this.takers.push(resolve));
    }
    if (this.size < max && lingerMs > 0 && !this.closed) {
      const until = performance.now() + lingerMs;
      for (let left = lingerMs; this.size < max && left > 0 && !this.closed; left = until - performance.now())
        await this.more(left);
    }
    const out = this.items.slice(this.head, this.head + max);
    this.head += out.length;
    if (this.head === this.items.length) {
      this.items = [];
      this.head = 0;
    } else if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    // As many as there is room for now.
    for (let free = this.limit - this.size - this.promised; free > 0 && this.putters.length > 0; free--) {
      this.promised++;
      this.putters.shift()!();
    }
    return out;
  }
  private more(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        const i = this.takers.indexOf(done);
        if (i >= 0) this.takers.splice(i, 1);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.takers.push(done);
    });
  }

  close() {
    this.closed = true;
    for (const w of this.takers.splice(0)) w();
    for (const w of this.putters.splice(0)) w();
  }
}
