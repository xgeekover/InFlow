import type { Line, Station } from '../shared/model.ts';

export interface Item {
  id: string;
  seq: number;
  attributes: Record<string, unknown>;
  createdAt: number;
}
export type LineEventName = 'enter' | 'start' | 'done' | 'exit' | 'down' | 'up' | 'reject' | 'status';
export interface LineEvent {
  on: LineEventName;
  station: Station;
  item: Item | null;
  /** Simulated milliseconds since the start. */
  at: number;
  detail: string;
  status: StationStatus;
}
export interface StationStatus {
  id: string;
  name: string;
  kind: Station['kind'];
  state: 'idle' | 'busy' | 'blocked' | 'down' | 'waiting';
  inside: number;
  capacity: number;
  done: number;
  rejected: number;
  failures: number;
  /** Shares of the time so far. */
  busy: number;
  down: number;
  blocked: number;
}
export interface LineSnapshot {
  at: number;
  created: number;
  finished: number;
  rejected: number;
  inside: number;
  avgLeadMs: number;
  stations: StationStatus[];
}

/** Small, fast and the same everywhere: the same seed gives the same line again. */
export function randomFrom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Slot {
  item: Item;
  state: 'permit' | 'working' | 'finished';
  /** When the work ends. While the station is down: how much work is left. */
  until: number;
  /** Changes whenever a planned end is not valid any more. */
  version: number;
}
interface Place {
  station: Station;
  random: () => number;
  slots: Slot[];
  down: boolean;
  permits: Set<string>;
  done: number;
  rejected: number;
  failures: number;
  busyMs: number;
  downMs: number;
  blockedMs: number;
  since: number;
}
interface Planned {
  at: number;
  order: number;
  run(): void;
}

/** Permits for items that have not arrived yet are kept, but not without limit. */
const MAX_EARLY_PERMITS = 10_000;

/** The nearest event first. */
class Agenda {
  private readonly heap: Planned[] = [];
  private order = 0;
  get next(): number | null {
    return this.heap[0]?.at ?? null;
  }
  add(at: number, run: () => void) {
    const { heap } = this;
    // Events of the same moment keep the order in which they were planned.
    heap.push({ at, order: this.order++, run });
    let i = heap.length - 1;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (!before(heap[i]!, heap[up]!)) break;
      [heap[i], heap[up]] = [heap[up]!, heap[i]!];
      i = up;
    }
  }
  take(): Planned {
    const { heap } = this;
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      for (let i = 0; ; ) {
        const [l, r] = [2 * i + 1, 2 * i + 2];
        let least = i;
        if (l < heap.length && before(heap[l]!, heap[least]!)) least = l;
        if (r < heap.length && before(heap[r]!, heap[least]!)) least = r;
        if (least === i) break;
        [heap[i], heap[least]] = [heap[least]!, heap[i]!];
        i = least;
      }
    }
    return top;
  }
}
const before = (a: Planned, b: Planned) => a.at < b.at || (a.at === b.at && a.order < b.order);

/**
 * A production line in simulated time. It knows nothing about clocks, threads or messages: someone
 * moves the time on and is told what happened, so the same line runs in a test within a moment and
 * next to real systems at real speed.
 */
export class LineCore {
  private readonly line: Line;
  private readonly places: Place[];
  private readonly agenda = new Agenda();
  private readonly makeItem: (seq: number, at: number) => Item;
  private readonly emit: (e: LineEvent) => void;
  private now = 0;
  private created = 0;
  private finished = 0;
  private rejected = 0;
  private leadMs = 0;

  constructor(line: Line, makeItem: (seq: number, at: number) => Item, emit: (e: LineEvent) => void) {
    this.line = line;
    this.makeItem = makeItem;
    this.emit = emit;
    if (line.stations.length === 0) throw new Error('The line has no stations');
    this.places = line.stations.map((station, i) => ({
      station,
      random: randomFrom(line.seed + (i + 1) * 7919),
      slots: [],
      down: false,
      permits: new Set(),
      done: 0,
      rejected: 0,
      failures: 0,
      busyMs: 0,
      downMs: 0,
      blockedMs: 0,
      since: 0,
    }));
    this.places.forEach((p, i) => {
      if (p.station.mtbfMs > 0) this.planFailure(i);
      if (p.station.statusMs > 0) this.planStatus(i);
    });
    this.feed();
  }

  /** Nothing is left to do. A line without a number of items never ends. */
  get over(): boolean {
    return this.line.items > 0 && this.created >= this.line.items && this.places.every((p) => p.slots.length === 0);
  }
  get next(): number | null {
    return this.agenda.next;
  }
  /** Lets everything happen up to this moment. */
  advance(to: number): void {
    for (;;) {
      const at = this.agenda.next;
      if (at === null || at > to) break;
      this.now = at;
      this.agenda.take().run();
      if (this.over) return;
    }
    this.now = Math.max(this.now, to);
  }

  permit(stationId: string, itemId: string): boolean {
    const i = this.places.findIndex((p) => p.station.id === stationId);
    const p = this.places[i];
    if (!p) return false;
    const slot = p.slots.find((s) => s.state === 'permit' && s.item.id === itemId);
    if (slot) this.begin(i, slot);
    else if (p.permits.size < MAX_EARLY_PERMITS) p.permits.add(itemId);
    return slot !== undefined;
  }

  snapshot(): LineSnapshot {
    return {
      at: this.now,
      created: this.created,
      finished: this.finished,
      rejected: this.rejected,
      inside: this.places.reduce((n, p) => n + p.slots.length, 0),
      avgLeadMs: this.finished > 0 ? this.leadMs / this.finished : 0,
      stations: this.places.map((p) => this.status(p)),
    };
  }
  private status(p: Place): StationStatus {
    this.account(p);
    const total = Math.max(1, this.now);
    return {
      id: p.station.id,
      name: p.station.name,
      kind: p.station.kind,
      state: stateOf(p),
      inside: p.slots.length,
      capacity: p.station.capacity,
      done: p.done,
      rejected: p.rejected,
      failures: p.failures,
      busy: p.busyMs / total,
      down: p.downMs / total,
      blocked: p.blockedMs / total,
    };
  }
  /** Adds the time since the last change to the state the station was in. */
  private account(p: Place) {
    const passed = this.now - p.since;
    p.since = this.now;
    if (passed <= 0) return;
    const state = stateOf(p);
    if (state === 'down') p.downMs += passed;
    else if (state === 'busy') p.busyMs += passed;
    else if (state === 'blocked') p.blockedMs += passed;
  }
  private tell(on: LineEventName, p: Place, item: Item | null, detail = '') {
    this.emit({ on, station: p.station, item, at: this.now, detail, status: this.status(p) });
  }

  // ---- items -------------------------------------------------------------------------------

  /** New items, as long as there is room for them. */
  private feed() {
    const [first] = this.places;
    while (
      (this.line.items === 0 || this.created < this.line.items) &&
      first!.slots.length < first!.station.capacity &&
      // A source makes one after the other.
      (first!.station.kind !== 'source' || first!.slots.every((s) => s.state === 'finished'))
    )
      this.enter(0, this.makeItem(++this.created, this.now));
  }

  private enter(i: number, item: Item) {
    const p = this.places[i]!;
    this.account(p);
    const slot: Slot = { item, state: 'permit', until: 0, version: 0 };
    p.slots.push(slot);
    this.tell('enter', p, item);
    const { permit } = p.station;
    if (!permit || p.permits.delete(item.id)) {
      this.begin(i, slot);
      return;
    }
    const { version } = slot;
    this.agenda.add(this.now + permit.timeoutMs, () => {
      if (slot.state === 'permit' && slot.version === version) this.reject(i, slot, 'no permit in time');
    });
  }

  private begin(i: number, slot: Slot) {
    const p = this.places[i]!;
    this.account(p);
    const { cycleMs, jitter } = p.station;
    const work = Math.max(1, cycleMs * (1 + (p.random() * 2 - 1) * jitter));
    slot.state = 'working';
    this.tell('start', p, slot.item);
    if (p.down) slot.until = work;
    else this.plan(i, slot, work);
  }
  private plan(i: number, slot: Slot, work: number) {
    slot.until = this.now + work;
    const version = ++slot.version;
    this.agenda.add(slot.until, () => {
      if (slot.version === version && slot.state === 'working') this.complete(i, slot);
    });
  }

  private complete(i: number, slot: Slot) {
    const p = this.places[i]!;
    this.account(p);
    p.done++;
    if (p.station.rejectRate > 0 && p.random() < p.station.rejectRate) {
      this.reject(i, slot, 'rejected by inspection');
      return;
    }
    slot.state = 'finished';
    this.tell('done', p, slot.item);
    this.move(i);
    // A source goes on with the next item while the last one waits for its way out.
    if (i === 0) this.feed();
  }

  private reject(i: number, slot: Slot, reason: string) {
    const p = this.places[i]!;
    this.account(p);
    p.rejected++;
    this.rejected++;
    p.slots = p.slots.filter((s) => s !== slot);
    this.tell('reject', p, slot.item, reason);
    this.pull(i);
  }

  /** Hands finished items on for as long as the next station has room. Nobody overtakes. */
  private move(i: number) {
    const p = this.places[i]!;
    const after = this.places[i + 1];
    for (;;) {
      const [slot] = p.slots;
      if (!slot || slot.state !== 'finished') {
        // On a conveyor the first one has to go first. Elsewhere any finished item may leave.
        const other = p.station.kind === 'conveyor' ? undefined : p.slots.find((s) => s.state === 'finished');
        if (!other) return;
        p.slots = [other, ...p.slots.filter((s) => s !== other)];
        continue;
      }
      if (after && after.slots.length >= after.station.capacity) return;
      this.account(p);
      p.slots.shift();
      this.tell('exit', p, slot.item);
      if (after) this.enter(i + 1, slot.item);
      else {
        this.finished++;
        this.leadMs += this.now - slot.item.createdAt;
      }
      this.pull(i);
    }
  }
  /** Room has become free, so the station before can hand something over. */
  private pull(i: number) {
    if (i === 0) this.feed();
    else this.move(i - 1);
  }

  // ---- failures and status -----------------------------------------------------------------

  private planFailure(i: number) {
    const p = this.places[i]!;
    this.agenda.add(this.now + -Math.log(1 - p.random()) * p.station.mtbfMs, () => this.breakDown(i));
  }
  private breakDown(i: number) {
    const p = this.places[i]!;
    this.account(p);
    p.down = true;
    p.failures++;
    for (const s of p.slots)
      if (s.state === 'working') {
        s.version++;
        s.until = Math.max(1, s.until - this.now);
      }
    this.tell('down', p, null);
    this.agenda.add(this.now + Math.max(1, -Math.log(1 - p.random()) * p.station.mttrMs), () => {
      this.account(p);
      p.down = false;
      this.tell('up', p, null);
      for (const s of p.slots) if (s.state === 'working') this.plan(i, s, s.until);
      this.planFailure(i);
    });
  }
  private planStatus(i: number) {
    const p = this.places[i]!;
    this.agenda.add(this.now + p.station.statusMs, () => {
      this.tell('status', p, p.slots[0]?.item ?? null);
      this.planStatus(i);
    });
  }
}

function stateOf(p: Place): StationStatus['state'] {
  if (p.down) return 'down';
  if (p.slots.some((s) => s.state === 'working')) return 'busy';
  if (p.slots.some((s) => s.state === 'permit')) return 'waiting';
  return p.slots.length > 0 ? 'blocked' : 'idle';
}
