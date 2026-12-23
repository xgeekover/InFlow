/** Dot paths with array indexes: `order.items[0].id` or `order.items.0.id`. */
export function parsePath(path: string): string[] {
  // The same few paths are looked up for every message.
  let keys = known.get(path);
  if (!keys) {
    keys = split(path);
    if (known.size >= 2000) known.clear();
    known.set(path, keys);
  }
  return keys;
}
const known = new Map<string, string[]>();

function split(path: string): string[] {
  return path
    .replace(/^\$\.?/, '')
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter((p) => p !== '');
}

const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);

export function getPath(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const key of parsePath(path)) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    if (Array.isArray(current) && key === 'length') {
      current = current.length;
      continue;
    }
    if (!Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

export function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const keys = parsePath(path);
  if (keys.length === 0) throw new Error('Path is empty');
  if (keys.some((k) => FORBIDDEN.has(k))) throw new Error(`Path is not allowed: ${path}`);
  let current: Record<string, unknown> = root;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i]!;
    const next = current[key];
    if (next === null || typeof next !== 'object') current[key] = /^\d+$/.test(keys[i + 1]!) ? [] : {};
    current = current[key] as Record<string, unknown>;
  }
  current[keys.at(-1)!] = value;
}
