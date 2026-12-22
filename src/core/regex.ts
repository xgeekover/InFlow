import { createContext, Script } from 'node:vm';

const LIMIT_MS = 100;
const MAX_TEXT = 10_000;
const sandbox = createContext({ pattern: null as RegExp | null, text: '' });
const script = new Script('pattern.test(text)');

/**
 * Tests a pattern the user wrote. A pattern such as `(a+)+$` can take minutes on one short message,
 * so anything that is able to backtrack that much runs with a time limit.
 */
export function matchesPattern(pattern: string, text: string): boolean {
  if (pattern.length > 500) throw new Error('Pattern is longer than 500 characters');
  const re = new RegExp(pattern, 'u');
  const input = text.slice(0, MAX_TEXT);
  if ((pattern.match(/[*+{]/g) ?? []).length <= 1 && !/[|\\]\d?/.test(pattern.replace(/\\[dwsDWSbB.]/g, '')))
    return re.test(input);
  sandbox.pattern = re;
  sandbox.text = input;
  try {
    return script.runInContext(sandbox, { timeout: LIMIT_MS }) as boolean;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT')
      throw new Error(`The pattern takes too long: ${pattern}`);
    throw e;
  }
}
