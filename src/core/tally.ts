/** The same error many times, as one entry. */
export interface ErrorCount {
  /** The step it happened at. Empty when it was none. */
  nodeId: string;
  /** Empty when there were too many different ones to tell. */
  text: string;
  count: number;
  /** The other side is away. This is said once, when it begins. */
  outage?: true;
}
const MAX_KINDS = 50;
/** Longer than anybody keeps, so that a password is still whole where it is hidden later. */
const MAX_TEXT = 2000;
/** Enough to tell errors apart. */
const MAX_SHAPE = 300;

/**
 * What stays the same when an error happens again: numbers and IDs change from one time to the
 * next, while the number of a status or an error code says which error it is.
 */
export const shapeOf = (text: string): string =>
  text
    .slice(0, MAX_SHAPE)
    .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '#')
    .replace(/(?<!(?:status|code|error|ORA-)\W{0,2}\d*)\d+/gi, '#');

/** Counts errors where thousands can happen in a second, until somebody takes the counts. */
export class Tally {
  private counts = new Map<string, ErrorCount>();
  private outages: ErrorCount[] = [];

  add(text: string, nodeId = '', count = 1) {
    if (count <= 0) return;
    let short = text.slice(0, MAX_TEXT);
    let key = `${nodeId}|${shapeOf(short)}`;
    // Too many different ones: from here on they only count for their step.
    if (!this.counts.has(key) && this.counts.size >= MAX_KINDS) {
      key = `${nodeId}|`;
      short = '';
    }
    const known = this.counts.get(key);
    if (known) {
      known.count += count;
      known.text = short;
    } else this.counts.set(key, { nodeId, text: short, count });
  }
  outage(text: string, nodeId: string) {
    this.outages.push({ nodeId, text: text.slice(0, MAX_TEXT), count: 1, outage: true });
  }
  take(): ErrorCount[] {
    if (this.counts.size === 0 && this.outages.length === 0) return [];
    const all = [...this.counts.values(), ...this.outages];
    this.counts = new Map();
    this.outages = [];
    return all;
  }
}
