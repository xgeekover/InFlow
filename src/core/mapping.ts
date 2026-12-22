import type { Mapping, MappingRule } from '../shared/model.ts';
import { getPath, setPath } from './path.ts';
import { formatDate, renderValue, type Scope, toText } from './template.ts';

function applyTransform(rule: MappingRule, value: unknown): unknown {
  const text = toText(value);
  switch (rule.transform) {
    case 'none':
      return value;
    case 'string':
      return text;
    case 'number': {
      const n = Number(text);
      if (text.trim() === '' || Number.isNaN(n)) throw new Error(`"${text}" is not a number`);
      return n;
    }
    case 'boolean':
      return /^(1|y|yes|true)$/i.test(text);
    case 'upper':
      return text.toUpperCase();
    case 'lower':
      return text.toLowerCase();
    case 'trim':
      return text.trim();
    case 'padStart':
    case 'padEnd': {
      const [width, fill = ' '] = rule.arg.split(',');
      return rule.transform === 'padStart' ? text.padStart(Number(width), fill) : text.padEnd(Number(width), fill);
    }
    case 'date': {
      const date = new Date(typeof value === 'number' ? value : text);
      if (Number.isNaN(date.getTime())) throw new Error(`"${text}" is not a date`);
      return formatDate(date, rule.arg);
    }
    case 'lookup': {
      const table = new Map(rule.arg.split(',').map((p) => p.split('=').map((s) => s.trim()) as [string, string]));
      const found = table.get(text) ?? table.get('*');
      if (found === undefined) throw new Error(`"${text}" is not in the lookup table`);
      return found;
    }
    case 'default':
      return value === undefined || value === null || value === '' ? rule.arg : value;
  }
}

/** Builds the target message. Every failing rule is reported, not only the first. */
export function applyMapping(mapping: Mapping, source: unknown, scope: Scope = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const rule of mapping.rules) {
    try {
      const value = rule.source.includes('{{')
        ? renderValue(rule.source, { ...scope, source })
        : rule.source === ''
          ? undefined
          : getPath(source, rule.source);
      const result = applyTransform(rule, value);
      if (result !== undefined) setPath(out, rule.target, result);
    } catch (e) {
      errors.push(`${rule.target}: ${(e as Error).message}`);
    }
  }
  if (errors.length > 0) throw new Error(`Mapping "${mapping.name}" failed. ${errors.join('; ')}`);
  return out;
}
