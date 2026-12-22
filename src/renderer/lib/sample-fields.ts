import { SchemaField } from '../../shared/model.ts';

/** Field definitions that describe a JSON sample, or null when it is not a JSON object. */
export function fieldsFromSample(sample: string): SchemaField[] | null {
  let value: unknown;
  try {
    value = JSON.parse(sample);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: SchemaField[] = [];
  const add = (path: string, v: unknown) => {
    if (v === null || v === undefined || out.length >= 1000) return;
    const type =
      typeof v === 'number'
        ? Number.isInteger(v)
          ? 'integer'
          : 'number'
        : typeof v === 'boolean'
          ? 'boolean'
          : Array.isArray(v)
            ? 'array'
            : typeof v === 'object'
              ? 'object'
              : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v as string)
                ? 'datetime'
                : 'string';
    out.push(SchemaField.parse({ path, type, required: true }));
    if (type === 'object') for (const [k, x] of Object.entries(v as object)) add(`${path}.${k}`, x);
    // One element stands for all of them.
    if (type === 'array') {
      const first = (v as unknown[])[0];
      if (first !== null && typeof first === 'object' && !Array.isArray(first))
        for (const [k, x] of Object.entries(first)) add(`${path}[].${k}`, x);
    }
  };
  for (const [k, v] of Object.entries(value)) add(k, v);
  return out;
}
