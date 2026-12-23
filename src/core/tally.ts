/** The same error many times, as one entry. */
export interface ErrorCount {
  /** The step it happened at. Empty when it was none. */
  nodeId: string;
  text: string;
  count: number;
}
const MAX_KINDS = 50;
const MAX_TEXT = 500;

/**
 * What stays the same when an error happens again: numbers and IDs change from one time to the
 * next, while the number of a status or an error code says which error it is.
 */
export const shapeOf = (text: string): string =>
  text
    .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '#')
    .replace(/(?<!(?:status|code|error|ORA-)\W{0,2}\d*)\d+/gi, '#');

/** Counts errors where thousands can happen in a second, until somebody takes the counts. */
export class Tally {
  private counts = new Map<string, ErrorCount>();

  add(text: string, nodeId = '', count = 1) {
    if (count <= 0) return;
    const short = text.slice(0, MAX_TEXT);
    let key = `${nodeId}|${shapeOf(short)}`;
    // Too many different ones: from here on they only count for their step.
    if (!this.counts.has(key) && this.counts.size >= MAX_KINDS) key = `${nodeId}|`;
    const known = this.counts.get(key);
    if (known) {
      known.count += count;
      known.text = short;
    } else this.counts.set(key, { nodeId, text: short, count });
  }
  take(): ErrorCount[] {
    if (this.counts.size === 0) return [];
    const all = [...this.counts.values()];
    this.counts = new Map();
    return all;
  }
}
