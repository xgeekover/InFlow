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

  constructor(kind: Framing, fixed: number) {
    if (kind === 'fixed' && !(fixed > 0)) throw new Error('Fixed framing needs a length');
    this.kind = kind;
    this.fixed = fixed;
  }

  push(chunk: Buffer): Buffer[] {
    if (this.kind === 'none') return [chunk];
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const out: Buffer[] = [];
    let at = 0;
    for (;;) {
      const next = this.take(at);
      if (!next) break;
      out.push(next.body);
      at = next.end;
    }
    this.buffer = this.buffer.subarray(at);
    if (this.buffer.length > MAX_FRAME) throw new Error('Message is larger than 64 MB');
    return out;
  }

  private take(at: number): { body: Buffer; end: number } | null {
    const b = this.buffer;
    switch (this.kind) {
      case 'newline':
      case 'crlf': {
        const end = this.kind === 'newline' ? b.indexOf(LF, at) : b.indexOf('\r\n', at);
        return end < 0 ? null : { body: b.subarray(at, end), end: end + (this.kind === 'newline' ? 1 : 2) };
      }
      case 'stx-etx': {
        const start = b.indexOf(STX, at);
        const end = start < 0 ? -1 : b.indexOf(ETX, start + 1);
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
