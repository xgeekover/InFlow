/** Resolves when nobody else changes these files, with what has to be called when it is done. */
export type LockFiles = (paths: string[]) => Promise<() => void>;

/** One after the other for each name. `owner` is whoever may go away without giving them back. */
export class Locks {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly held = new Map<unknown, Set<() => void>>();

  async take(names: string[], owner: unknown = null): Promise<() => void> {
    let free!: () => void;
    const own = new Promise<void>((r) => {
      free = r;
    });
    // All at once, so two that want the same names can never wait for each other.
    const before = Promise.all(names.map((n) => this.tails.get(n)));
    // One that goes away while it waits must not let the next one past whoever is still at work.
    const over = Promise.all([before, own]).then(() => {
      for (const n of names) if (this.tails.get(n) === over) this.tails.delete(n);
    });
    for (const n of names) this.tails.set(n, over);
    const mine = this.held.get(owner) ?? new Set();
    this.held.set(owner, mine);
    const release = () => {
      free();
      mine.delete(release);
      if (mine.size === 0 && this.held.get(owner) === mine) this.held.delete(owner);
    };
    mine.add(release);
    await before;
    return release;
  }
  releaseAll(owner: unknown) {
    for (const release of [...(this.held.get(owner) ?? [])]) release();
  }
}
