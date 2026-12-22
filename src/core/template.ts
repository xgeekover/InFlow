import { randomInt, randomUUID } from 'node:crypto';
import { getPath } from './path.ts';

/**
 * `{{path}}` substitution. There is no script evaluation: a token is either a path into the
 * scope or one of the fixed functions below.
 */
export type Scope = Record<string, unknown>;

const TOKEN = /\{\{\s*([^{}]+?)\s*\}\}/g;
let sequence = 0;

function pad(n: number, width = 2) {
  return String(n).padStart(width, '0');
}

export function formatDate(date: Date, pattern: string): string {
  if (!pattern || pattern === 'iso') return date.toISOString();
  if (pattern === 'epoch') return String(date.getTime());
  return pattern
    .replace(/yyyy/g, String(date.getFullYear()))
    .replace(/MM/g, pad(date.getMonth() + 1))
    .replace(/dd/g, pad(date.getDate()))
    .replace(/HH/g, pad(date.getHours()))
    .replace(/mm/g, pad(date.getMinutes()))
    .replace(/ss/g, pad(date.getSeconds()))
    .replace(/SSS/g, pad(date.getMilliseconds(), 3));
}

function evaluate(token: string, scope: Scope): unknown {
  if (!token.startsWith('$')) return getPath(scope, token);
  const [name, ...args] = token.split(/\s+/);
  switch (name) {
    case '$uuid':
      return randomUUID();
    case '$now':
      return formatDate(new Date(), args.join(' ') || 'iso');
    case '$seq':
      sequence += 1;
      return args[0] ? pad(sequence, Number(args[0])) : sequence;
    case '$randomInt': {
      const min = Math.trunc(Number(args[0] ?? 0));
      const max = Math.trunc(Number(args[1] ?? 100));
      if (!(max >= min)) throw new Error(`$randomInt needs min <= max: ${token}`);
      return randomInt(min, max + 1);
    }
    default:
      throw new Error(`Unknown template function: ${name}`);
  }
}

export function toText(value: unknown): string {
  if (value === undefined || value === null) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** Paths in a template that lead nowhere. */
export function unknownPaths(template: string, scope: Scope): string[] {
  return [...template.matchAll(TOKEN)]
    .map((m) => m[1]!)
    .filter((token) => !token.startsWith('$') && getPath(scope, token) === undefined);
}

/** Resolves to text. A missing value becomes an empty string. */
export function renderText(template: string, scope: Scope): string {
  return template.replace(TOKEN, (_, token: string) => toText(evaluate(token, scope)));
}

/** Resolves to the value itself when the template is a single token, so types survive. */
export function renderValue(template: string, scope: Scope): unknown {
  const only = /^\s*\{\{\s*([^{}]+?)\s*\}\}\s*$/.exec(template);
  return only ? evaluate(only[1]!, scope) : renderText(template, scope);
}

/**
 * Renders a JSON document. Inside a string literal the value is escaped as string content;
 * outside one it is written as JSON, so `{"qty": {{order.qty}}}` keeps the number.
 */
export function renderJson(template: string, scope: Scope): string {
  let out = '';
  let last = 0;
  let inString = false;
  const scan = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '\\' && inString) i++;
      else if (text[i] === '"') inString = !inString;
    }
    out += text;
  };
  for (const match of template.matchAll(TOKEN)) {
    scan(template.slice(last, match.index));
    const value = evaluate(match[1]!, scope);
    out += inString ? JSON.stringify(toText(value)).slice(1, -1) : JSON.stringify(value ?? null);
    last = match.index + match[0].length;
  }
  scan(template.slice(last));
  return out;
}

export function renderRecord(record: Record<string, string>, scope: Scope): Record<string, string> {
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, renderText(v, scope)]));
}

/**
 * Renders a message body. Structured text (JSON) becomes a value; anything else stays text.
 * `structured` is false for channels whose messages are plain text or hex.
 */
export function renderPayload(template: string, scope: Scope, structured: boolean): unknown {
  if (template.trim() === '') return undefined;
  if (/^\s*\{\{[^{}]+\}\}\s*$/.test(template)) return renderValue(template, scope);
  if (!structured) return renderText(template, scope);
  const text = renderJson(template, scope);
  try {
    return JSON.parse(text);
  } catch (e) {
    // A deliberately broken body is a valid test, but only when it does not look like JSON.
    if (/^\s*[{[]/.test(template)) throw new Error(`Payload is not valid JSON: ${(e as Error).message}`);
    return renderText(template, scope);
  }
}
