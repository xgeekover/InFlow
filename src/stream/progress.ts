/** Something that has to be finished before its place in the source may be given up. */
export interface Token {
  /** One more output depends on it. */
  hold(): void;
  /** One output is finished, whether it was delivered or put aside. */
  done(): void;
}

class Place implements Token {
  readonly position: string;
  private refs = 1;
  private readonly finished: () => void;
  complete = false;

  constructor(position: string, finished: () => void) {
    this.position = position;
    this.finished = finished;
  }
  hold() {
    this.refs++;
  }
  done() {
    if (--this.refs > 0 || this.complete) return;
    this.complete = true;
    this.finished();
  }
}
class Partition {
  readonly places: Place[] = [];
  head = 0;
  /** Everything up to here is finished. */
  floor: string | null = null;
}

/**
 * Knows how far each partition is finished without a gap. Events overtake each other on the way to
 * their outputs, but the saved position moves only past events that are all done, so none is lost
 * when the stream stops at any moment.
 */
export class Progress {
  private readonly partitions = new Map<string, Partition>();
  private readonly moved = new Set<string>();
  private readonly idle: (() => void)[] = [];
  open = 0;

  begin(partition: string, position: string): Token {
    let p = this.partitions.get(partition);
    if (!p) {
      p = new Partition();
      this.partitions.set(partition, p);
    }
    const own = p;
    const place = new Place(position, () => this.finish(partition, own));
    own.places.push(place);
    this.open++;
    return place;
  }
  private finish(name: string, p: Partition) {
    this.open--;
    while (p.places[p.head]?.complete) {
      p.floor = p.places[p.head]!.position;
      p.head++;
      this.moved.add(name);
    }
    if (p.head > 1024 && p.head * 2 > p.places.length) {
      p.places.splice(0, p.head);
      p.head = 0;
    }
    if (this.open === 0) for (const w of this.idle.splice(0)) w();
  }

  /** Positions that moved since the last call. */
  take(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const name of this.moved) out[name] = this.partitions.get(name)!.floor!;
    this.moved.clear();
    return out;
  }
  /** Puts back what could not be saved. */
  restore(positions: Record<string, string>) {
    for (const name in positions) this.moved.add(name);
  }
  floor(partition: string): string | null {
    return this.partitions.get(partition)?.floor ?? null;
  }
  /** Resolves when nothing is on its way. */
  async settled(): Promise<void> {
    if (this.open > 0) await new Promise<void>((resolve) => this.idle.push(resolve));
  }
}

/** Finished together with everything that went into it, such as the events of a window. */
export class GroupToken implements Token {
  private refs = 1;
  private readonly members: Token[];
  constructor(members: Token[]) {
    this.members = members;
  }
  hold() {
    this.refs++;
  }
  done() {
    if (--this.refs === 0) for (const m of this.members) m.done();
  }
}
