/** Splits a byte stream into messages and adds the matching frame when sending. */
export type Framing = 'newline' | 'crlf' | 'stx-etx' | 'length-2' | 'length-4' | 'fixed' | 'none';

const MAX_FRAME = 64 * 1024 * 1024;
const LF = 0x0a;
const STX = 0x02;
const ETX = 0x03;

export function frame(kind: Framing, body: Buffer, fixed: number): Buffer {
  switch (kind) {
    case 'newline':
      return Buffer.concat([body, Buffer.from([LF])]);
    case 'crlf':
      return Buffer.concat([body, Buffer.from('\r\n')]);
    case 'stx-etx':
      return Buffer.concat([Buffer.from([STX]), body, Buffer.from([ETX])]);
    case 'length-2': {
      if (body.length > 0xffff) throw new Error('Message is too long for a 2-byte length');
      const head = Buffer.alloc(2);
      head.writeUInt16BE(body.length);
      return Buffer.concat([head, body]);
    }
    case 'length-4': {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(body.length);
      return Buffer.concat([head, body]);
    }
    case 'fixed':
      if (body.length !== fixed) throw new Error(`Message is ${body.length} bytes, not ${fixed}`);
      return body;
    case 'none':
      return body;
  }
}

export class FrameReader {
  private readonly kind: Framing;
  private readonly fixed: number;
  private buffer: Buffer = Buffer.alloc(0);
  /** Memory behind `buffer`; it doubles, so a long message in small pieces is not copied every time. */
  private store: Buffer = this.buffer;
  /** Up to here the start of the buffer is known to hold no end of a message. */
  private searched = 0;

  constructor(kind: Framing, fixed: number) {
    if (kind === 'fixed' && !(fixed > 0)) throw new Error('Fixed framing needs a length');
    this.kind = kind;
    this.fixed = fixed;
  }

  push(chunk: Buffer): Buffer[] {
    if (this.kind === 'none') return [chunk];
    this.append(chunk);
    const out: Buffer[] = [];
    let at = 0;
    for (;;) {
      const next = this.take(at);
      if (!next) break;
      out.push(next.body);
      at = next.end;
    }
    if (at > 0) {
      // The messages handed out still point into the old memory.
      this.buffer = Buffer.from(this.buffer.subarray(at));
      this.store = this.buffer;
      this.searched = 0;
    }
    if (this.buffer.length > MAX_FRAME) throw new Error('Message is larger than 64 MB');
    return out;
  }

  private append(chunk: Buffer) {
    const used = this.buffer.length;
    if (used + chunk.length > this.store.length) {
      const larger = Buffer.allocUnsafe(Math.max(1024, (used + chunk.length) * 2));
      this.buffer.copy(larger);
      this.store = larger;
    }
    chunk.copy(this.store, used);
    this.buffer = this.store.subarray(0, used + chunk.length);
  }

  /** Finds the end of a message without looking twice at what an earlier chunk already ruled out. */
  private find(mark: number | string, from: number): number {
    const found = this.buffer.indexOf(mark, Math.max(from, this.searched));
    if (found < 0) this.searched = Math.max(0, this.buffer.length - 1);
    return found;
  }

  private take(at: number): { body: Buffer; end: number } | null {
    const b = this.buffer;
    switch (this.kind) {
      case 'newline':
      case 'crlf': {
        const end = this.kind === 'newline' ? this.find(LF, at) : this.find('\r\n', at);
        return end < 0 ? null : { body: b.subarray(at, end), end: end + (this.kind === 'newline' ? 1 : 2) };
      }
      case 'stx-etx': {
        const start = b.indexOf(STX, at);
        const end = start < 0 ? -1 : this.find(ETX, start + 1);
        return end < 0 ? null : { body: b.subarray(start + 1, end), end: end + 1 };
      }
      case 'length-2':
      case 'length-4': {
        const head = this.kind === 'length-2' ? 2 : 4;
        if (b.length - at < head) return null;
        const length = head === 2 ? b.readUInt16BE(at) : b.readUInt32BE(at);
        if (length > MAX_FRAME) throw new Error(`Frame length ${length} is not plausible; check the framing`);
        return b.length - at < head + length
          ? null
          : { body: b.subarray(at + head, at + head + length), end: at + head + length };
      }
      default:
        return b.length - at < this.fixed ? null : { body: b.subarray(at, at + this.fixed), end: at + this.fixed };
    }
  }
}
