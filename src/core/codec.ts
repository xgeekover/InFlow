import iconv from 'iconv-lite';
import type { Codec, MessageSchema } from '../shared/model.ts';
import { decodeWithSchema, encodeWithSchema } from './schema.ts';

/** Bytes on the wire to a value the engine can inspect, and back. Shared by every protocol. */
export interface MessageCodec {
  encode(payload: unknown): Buffer;
  decode(bytes: Uint8Array): unknown;
}

/** Deeper messages are kept as text: walking them recursively would overflow the stack. */
const MAX_DEPTH = 200;

function toBuffer(text: string, encoding: Codec['encoding']): Buffer {
  if (encoding !== 'euc-kr' && encoding !== 'latin1') return Buffer.from(text, encoding);
  // Korean systems that say EUC-KR send CP949, which holds every modern syllable.
  const bytes = iconv.encode(text, encoding === 'euc-kr' ? 'cp949' : 'latin1');
  if (toText(bytes, encoding) !== text) {
    const lost = [...text].find(
      (ch) => toText(iconv.encode(ch, encoding === 'euc-kr' ? 'cp949' : 'latin1'), encoding) !== ch,
    );
    throw new Error(`Character cannot be written in ${encoding.toUpperCase()}: ${lost}`);
  }
  return bytes;
}

function toText(bytes: Uint8Array, encoding: Codec['encoding']): string {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return encoding === 'euc-kr' ? iconv.decode(buffer, 'cp949') : buffer.toString(encoding);
}

function tooDeep(value: unknown): boolean {
  let level: unknown[] = [value];
  for (let depth = 0; depth <= MAX_DEPTH; depth++) {
    level = level.flatMap((v) => (v !== null && typeof v === 'object' ? Object.values(v) : []));
    if (level.length === 0) return false;
  }
  return true;
}
function parseJson(text: string): unknown {
  // Counting brackets is cheap and rules out nearly every message without walking it.
  if ((text.match(/[[{]/g)?.length ?? 0) <= MAX_DEPTH) return JSON.parse(text);
  const value = JSON.parse(text);
  if (tooDeep(value)) throw new Error('The message is nested too deeply');
  return value;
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
        return parseJson(text);
      } catch {
        return text;
      }
    },
  };
}
