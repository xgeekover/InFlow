import type { Assertion, AssertionResult, Condition, ConditionGroup } from '../shared/model.ts';
import { matchesPattern } from './regex.ts';
import { renderText, renderValue, type Scope, toText, unknownPaths } from './template.ts';

/** `Date.parse` accepts codes such as "A-05", so only text that looks like a date is compared as one. */
const DATE = /^\s*\d{4}-\d{2}(-\d{2}|$)/;
const NUMERIC = /^\s*-?\d+(\.\d+)?([eE][+-]?\d+)?\s*$/;

function compareOrder(a: unknown, b: string): number | null {
  if (a === undefined || a === null || toText(a) === '') return null;
  const left = toText(a);
  if (NUMERIC.test(left) && NUMERIC.test(b)) return Number(left) - Number(b);
  if (DATE.test(left) && DATE.test(b)) {
    const [da, db] = [Date.parse(left), Date.parse(b)];
    if (!Number.isNaN(da) && !Number.isNaN(db)) return da - db;
  }
  return left < b ? -1 : left > b ? 1 : 0;
}

function equals(a: unknown, b: string): boolean {
  if (a !== null && typeof a === 'object') {
    try {
      return canonical(a) === canonical(JSON.parse(b));
    } catch {
      return false;
    }
  }
  const left = toText(a);
  if (left === b) return true;
  // 12 and "12.0" are the same quantity; "007" and "7" are not the same code.
  return typeof a === 'number' && NUMERIC.test(b) && a === Number(b);
}

/** JSON with sorted keys, so property order does not matter. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
}

/**
 * What to do with a `{{name}}` on the right that does not exist: a check fails, a decision in the
 * flow stops the step, a simulator rule reads it as empty, because state starts out empty, and a
 * filter skips the message, because not every message has the same fields.
 */
type Unknown = 'fail' | 'throw' | 'empty' | 'skip';

export function evaluateCondition(
  c: Condition,
  scope: Scope,
  onUnknown: Unknown = 'fail',
): { passed: boolean; actual: unknown; expected: string } {
  // A bare path is the common case in forms, so braces are optional on the left.
  const actual = c.left.includes('{{') ? renderValue(c.left, scope) : renderValue(`{{${c.left}}}`, scope);
  const about = c.op === 'exists' || c.op === 'notExists';
  // Comparing with a value that does not exist would let a misspelled name pass as an empty text.
  if (!about && onUnknown !== 'empty') {
    const unknown = unknownPaths(c.right, scope);
    if (unknown.length > 0) {
      const text = `${c.right} (unknown: ${unknown.join(', ')})`;
      if (onUnknown === 'throw') throw new Error(`The condition compares with a value that does not exist: ${text}`);
      return { passed: false, actual, expected: text };
    }
    // The same goes for a check of something that is not there, such as "result ne ERROR".
    if (onUnknown === 'fail' && actual === undefined) return { passed: false, actual, expected: c.right };
    // null is a value of its own, not an empty text.
    if (/^\s*\{\{[^{}]+\}\}\s*$/.test(c.right) && renderValue(c.right, scope) === null)
      return { passed: c.op === 'eq' ? actual === null : c.op === 'ne' && actual !== null, actual, expected: 'null' };
  }
  const expected = renderText(c.right, scope);
  const order = () => compareOrder(actual, expected);
  const passed = (() => {
    switch (c.op) {
      case 'eq':
        return equals(actual, expected);
      case 'ne':
        return !equals(actual, expected);
      case 'gt':
        return (order() ?? Number.NaN) > 0;
      case 'gte':
        return (order() ?? Number.NaN) >= 0;
      case 'lt':
        return (order() ?? Number.NaN) < 0;
      case 'lte':
        return (order() ?? Number.NaN) <= 0;
      case 'contains':
        return Array.isArray(actual) ? actual.some((v) => equals(v, expected)) : toText(actual).includes(expected);
      case 'notContains':
        return Array.isArray(actual) ? !actual.some((v) => equals(v, expected)) : !toText(actual).includes(expected);
      case 'matches':
        return matchesPattern(expected, toText(actual));
      case 'exists':
        return actual !== undefined && actual !== null;
      case 'notExists':
        return actual === undefined || actual === null;
      case 'in':
        return expected
          .split(',')
          .map((v) => v.trim())
          .some((v) => equals(actual, v));
      case 'type':
        return (Array.isArray(actual) ? 'array' : actual === null ? 'null' : typeof actual) === expected;
    }
  })();
  return { passed, actual, expected };
}

export function evaluateGroup(group: ConditionGroup, scope: Scope, onUnknown: Unknown = 'throw'): boolean {
  if (group.items.length === 0) return true;
  const test = (c: Condition) => evaluateCondition(c, scope, onUnknown).passed;
  return group.all ? group.items.every(test) : group.items.some(test);
}

/** Values are given whole: they are masked before they are cut, or half a password could remain. */
export function runAssertions(assertions: Assertion[], scope: Scope): AssertionResult[] {
  return assertions.map((a) => {
    const name = a.name || `${a.left} ${a.op} ${a.right}`.trim();
    try {
      const r = evaluateCondition(a, scope);
      const actual = r.actual === undefined ? '(none)' : toText(r.actual);
      return { name, passed: r.passed, expected: `${a.op} ${r.expected}`.trim(), actual };
    } catch (e) {
      return { name, passed: false, expected: `${a.op} ${a.right}`, actual: `error: ${(e as Error).message}` };
    }
  });
}
