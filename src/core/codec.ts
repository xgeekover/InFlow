import type { Codec, MessageSchema } from '../shared/model.ts';
import { decodeWithSchema, encodeWithSchema } from './schema.ts';

/** Bytes on the wire to a value the engine can inspect, and back. Shared by every protocol. */
export interface MessageCodec {
  encode(payload: unknown): Buffer;
  decode(bytes: Uint8Array): unknown;
}

function toBuffer(text: string, encoding: Codec['encoding']): Buffer {
  if (encoding === 'euc-kr') return encodeEucKr(text);
  return Buffer.from(text, encoding);
}

function toText(bytes: Uint8Array, encoding: Codec['encoding']): string {
  // TextDecoder knows EUC-KR; Buffer does not.
  if (encoding === 'euc-kr') return new TextDecoder('euc-kr').decode(bytes);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(encoding);
}

let eucKrTable: Map<string, number> | null = null;
/** There is no built-in EUC-KR encoder, so the table is built once by decoding every code. */
function encodeEucKr(text: string): Buffer {
  if (!eucKrTable) {
    eucKrTable = new Map();
    const decoder = new TextDecoder('euc-kr');
    const pair = new Uint8Array(2);
    for (let hi = 0x81; hi <= 0xfe; hi++) {
      for (let lo = 0x41; lo <= 0xfe; lo++) {
        pair[0] = hi;
        pair[1] = lo;
        const ch = decoder.decode(pair);
        if (ch.length === 1 && ch !== '\ufffd') eucKrTable.set(ch, (hi << 8) | lo);
      }
    }
  }
  const out: number[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code < 0x80) out.push(code);
    else {
      const pair = eucKrTable.get(ch);
      if (pair === undefined) throw new Error(`Character cannot be written in EUC-KR: ${ch}`);
      out.push(pair >> 8, pair & 0xff);
    }
  }
  return Buffer.from(out);
}

export function createCodec(codec: Codec, schemas: MessageSchema[]): MessageCodec {
  if (codec.format === 'hex') {
    return {
      encode: (p) => {
        const text = String(p ?? '').replace(/\s+/g, '');
        if (!/^([0-9a-fA-F]{2})*$/.test(text)) throw new Error('Payload is not valid hex');
        return Buffer.from(text, 'hex');
      },
      decode: (b) => Buffer.from(b).toString('hex').toUpperCase(),
    };
  }
  if (codec.format === 'schema') {
    const schema = schemas.find((s) => s.id === codec.schemaId);
    if (!schema) throw new Error('The channel uses a message schema that does not exist');
    return {
      encode: (p) => toBuffer(encodeWithSchema(schema, p), codec.encoding),
      decode: (b) => {
        const text = toText(b, codec.encoding);
        try {
          return decodeWithSchema(schema, text);
        } catch {
          return text;
        }
      },
    };
  }
  if (codec.format === 'text') {
    return {
      encode: (p) => toBuffer(typeof p === 'string' ? p : JSON.stringify(p ?? ''), codec.encoding),
      decode: (b) => toText(b, codec.encoding),
    };
  }
  return {
    encode: (p) =>
      p === undefined || p === ''
        ? Buffer.alloc(0)
        : toBuffer(typeof p === 'string' ? p : JSON.stringify(p), codec.encoding),
    // Broken JSON is something a tester wants to see, so it stays as text instead of failing.
    decode: (b) => {
      const text = toText(b, codec.encoding);
      if (text === '') return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    },
  };
}
