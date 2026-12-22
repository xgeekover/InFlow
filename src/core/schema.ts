import type { AssertionResult, MessageSchema, SchemaField } from '../shared/model.ts';
import { getPath, setPath } from './path.ts';
import { matchesPattern } from './regex.ts';
import { toText } from './template.ts';

const clip = (s: string) => (s.length > 200 ? `${s.slice(0, 200)}…` : s);

function typeMatches(field: SchemaField, value: unknown): boolean {
  switch (field.type) {
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'datetime':
      return (typeof value === 'string' || typeof value === 'number') && !Number.isNaN(new Date(value).getTime());
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
  }
}

function checkValue(field: SchemaField, path: string, value: unknown): string[] {
  if (value === undefined || value === null) return field.required ? [`${path}: required`] : [];
  if (!typeMatches(field, value)) return [`${path}: expected ${field.type}, got ${clip(JSON.stringify(value) ?? '')}`];
  const problems: string[] = [];
  const text = toText(value);
  if (field.length !== null && field.type === 'string' && text.length > field.length)
    problems.push(`${path}: length ${text.length} is over ${field.length}`);
  if (typeof value === 'number') {
    if (field.min !== null && value < field.min) problems.push(`${path}: ${value} is below ${field.min}`);
    if (field.max !== null && value > field.max) problems.push(`${path}: ${value} is above ${field.max}`);
  }
  if (field.enumValues.length > 0 && !field.enumValues.includes(text))
    problems.push(`${path}: ${clip(text)} is not one of ${field.enumValues.join(', ')}`);
  if (field.pattern && !matchesPattern(field.pattern, text))
    problems.push(`${path}: ${clip(text)} does not match ${field.pattern}`);
  return problems;
}

const NONE = new Set<string>();
/** `items[].qty` applies the rule to every element. */
function expand(root: unknown, path: string, described: Set<string>): { path: string; value: unknown }[] {
  const at = path.indexOf('[]');
  if (at < 0) return [{ path, value: getPath(root, path) }];
  const head = path.slice(0, at);
  const rest = path.slice(at + 2).replace(/^\./, '');
  const list = head === '' ? root : getPath(root, head);
  // Whether the list itself may be missing is up to its own rule, when there is one. Otherwise a rule
  // for the elements of a list that is not there must not pass unnoticed.
  if (!Array.isArray(list) && described.has(head)) return [];
  if (!Array.isArray(list)) return [{ path: `${head || 'message'} (list)`, value: undefined }];
  return list.flatMap((item, i) =>
    rest === ''
      ? [{ path: `${head}[${i}]`, value: item }]
      : expand(item, rest, NONE).map((e) => ({ path: `${head}[${i}].${e.path}`, value: e.value })),
  );
}

/** Where text beyond the last field of a fixed-length or delimited message is kept. */
const EXTRA = '$extra';
/** Names of the fields that the text ended in the middle of. */
const CUT = '$cut';

export function validateMessage(schema: MessageSchema, message: unknown): string[] {
  if (schema.fields.length > 0 && (message === null || typeof message !== 'object'))
    return [`message: not ${schema.format === 'json' ? 'a JSON object' : 'structured'}: ${clip(toText(message))}`];
  const extra = (message as Record<string, unknown> | null)?.[EXTRA];
  if (extra !== undefined) return [`message: unexpected text after the last field: ${clip(toText(extra))}`];
  const cut = (message as Record<string, unknown> | null)?.[CUT];
  if (cut !== undefined) return [`${toText(cut)}: the message ends in the middle of this field`];
  const described = new Set(schema.fields.map((f) => f.path));
  return schema.fields.flatMap((f) =>
    expand(message, f.path, described).flatMap((e) => checkValue(f, e.path, e.value)),
  );
}

export function schemaAssertion(schema: MessageSchema, message: unknown): AssertionResult {
  const problems = validateMessage(schema, message);
  return {
    name: `schema: ${schema.name}`,
    passed: problems.length === 0,
    expected: 'valid',
    actual: problems.length === 0 ? 'valid' : problems.slice(0, 20).join('; '),
  };
}

function coerce(field: SchemaField, raw: string): unknown {
  const text = raw.trim();
  if (text === '') return field.type === 'string' ? '' : null;
  if (field.type === 'integer' || field.type === 'number') {
    const n = Number(text);
    return Number.isNaN(n) ? text : n;
  }
  if (field.type === 'boolean') return /^(1|y|true)$/i.test(text) ? true : /^(0|n|false)$/i.test(text) ? false : text;
  return text;
}

/** Fixed-length and delimited text to an object. Lengths count characters. */
export function decodeWithSchema(schema: MessageSchema, text: string): unknown {
  const out: Record<string, unknown> = {};
  if (schema.format === 'fixed') {
    let at = 0;
    for (const f of schema.fields) {
      const length = f.length ?? 0;
      const raw = text.slice(at, at + length);
      at += length;
      // Half of a number is a different number, so a cut field counts as missing. Senders do trim
      // trailing blanks, so a short text is kept.
      if (raw === '' && length > 0) continue;
      if (raw.length < length && f.type !== 'string') {
        out[CUT] = f.path;
        continue;
      }
      setPath(out, f.path, coerce(f, raw));
    }
    const rest = text.slice(at).trimEnd();
    if (rest !== '') out[EXTRA] = rest;
    return out;
  }
  if (schema.format === 'delimited') {
    const parts = text.replace(/\r?\n$/, '').split(schema.delimiter);
    schema.fields.forEach((f, i) => {
      if (parts[i] !== undefined) setPath(out, f.path, coerce(f, parts[i]!));
    });
    // Many systems end a record with the delimiter as well.
    const rest = parts.slice(schema.fields.length);
    if (rest.some((p) => p !== '')) out[EXTRA] = rest.join(schema.delimiter);
    return out;
  }
  return schema.format === 'json' ? JSON.parse(text) : text;
}

export function encodeWithSchema(schema: MessageSchema, message: unknown): string {
  if (typeof message === 'string') return message;
  if (schema.format === 'fixed') {
    return schema.fields
      .map((f) => {
        const length = f.length ?? 0;
        const text = toText(getPath(message, f.path));
        if (text.length > length) throw new Error(`${f.path}: "${clip(text)}" is longer than ${length} characters`);
        const numeric = f.type === 'integer' || f.type === 'number';
        return numeric && !text.startsWith('-') ? text.padStart(length, '0') : text.padEnd(length, ' ');
      })
      .join('');
  }
  if (schema.format === 'delimited') {
    return schema.fields
      .map((f) => {
        const text = toText(getPath(message, f.path));
        if (text.includes(schema.delimiter)) throw new Error(`${f.path}: value contains the delimiter`);
        return text;
      })
      .join(schema.delimiter);
  }
  return JSON.stringify(message);
}
