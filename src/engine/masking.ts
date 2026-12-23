const SENSITIVE_HEADER =
  /^(authorization|proxy-authorization|cookie|set-cookie|.*(api[-_]?key|token|secret|password).*)$/i;
const HIDDEN = '***';
/** Session values are remembered for one run, but not without limit. */
const MAX_LEARNED = 200;
const MAX_RECENT = 16;

/** Hides the values of headers that carry credentials. */
export function maskHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, SENSITIVE_HEADER.test(k) ? HIDDEN : v]));
}

/** Headers without those that carry credentials. For messages that are kept on disk. */
export function maskHeadersOut(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !SENSITIVE_HEADER.test(k)));
}

/** The forms in which a password turns up on the wire or in an echoed message. */
function formsOf(secret: string, users: string[]): string[] {
  const base64 = (s: string) => Buffer.from(s).toString('base64');
  return [
    secret,
    JSON.stringify(secret).slice(1, -1),
    encodeURIComponent(secret),
    base64(secret).replace(/=+$/, ''),
    ...users.map((u) => base64(`${u}:${secret}`).replace(/=+$/, '')),
  ];
}

/**
 * Removes credentials from what is stored or shown. A running scenario keeps the real values,
 * because a later step may need the token an earlier one received.
 */
export class Masker {
  private readonly fixed = new Set<string>();
  private readonly learned = new Set<string>();
  /** Learned after the pattern was built; folded into it once there are enough to be worth it. */
  private recent: string[] = [];
  private pattern: RegExp | null = null;
  private readonly parent: Masker | null;

  constructor(parent: Masker | null = null) {
    this.parent = parent;
  }
  /** `users` are the names a password is combined with, as in HTTP Basic. */
  add(secrets: string[], users: string[] = []): this {
    // Very short values would blank out ordinary text.
    for (const s of secrets) if (s.length >= 4) for (const form of formsOf(s, users)) this.fixed.add(form);
    this.build();
    return this;
  }
  /** Picks up cookies and tokens from headers, so that they are hidden wherever they are used later. */
  learn(headers: Record<string, string>) {
    for (const name in headers) {
      if (!SENSITIVE_HEADER.test(name)) continue;
      for (const value of sessionValues(name.toLowerCase(), headers[name]!)) {
        if (value.length < 8 || this.learned.has(value)) continue;
        this.learned.add(value);
        this.recent.push(value);
        if (this.learned.size > MAX_LEARNED) this.learned.delete(this.learned.values().next().value!);
      }
    }
    if (this.recent.length >= MAX_RECENT) this.build();
  }
  private build() {
    this.recent = [];
    const all = [...this.fixed, ...this.learned].sort((a, b) => b.length - a.length);
    this.pattern =
      all.length === 0 ? null : new RegExp(all.map((s) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('|'), 'g');
  }
  private get empty(): boolean {
    return this.pattern === null && this.recent.length === 0 && (this.parent?.empty ?? true);
  }
  text(value: string): string {
    if (value.length < 4) return value;
    let out = this.parent ? this.parent.text(value) : value;
    if (this.pattern) out = out.replace(this.pattern, HIDDEN);
    for (const s of this.recent) if (out.includes(s)) out = out.replaceAll(s, HIDDEN);
    return out;
  }
  headers(headers: Record<string, string>): Record<string, string> {
    return Object.fromEntries(Object.entries(maskHeaders(headers)).map(([k, v]) => [k, this.text(v)]));
  }
  /** Masks the texts inside a message body. Names of fields stay, so the body keeps its shape. */
  value<T>(value: T): T {
    return this.empty ? value : (this.walk(value) as T);
  }
  private walk(value: unknown): unknown {
    if (typeof value === 'string') return this.text(value);
    // A number is hidden only when all of it is the secret: digits in the middle are a coincidence.
    if (typeof value === 'number') return this.text(String(value)) === HIDDEN ? HIDDEN : value;
    if (value === null || typeof value !== 'object' || value instanceof Date) return value;
    if (Array.isArray(value)) return value.map((v) => this.walk(v));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.walk(v)]));
  }
}

function sessionValues(name: string, value: string): string[] {
  const afterEquals = (pair: string) => (pair.includes('=') ? pair.slice(pair.indexOf('=') + 1).trim() : '');
  if (name === 'cookie') return value.split(';').map(afterEquals);
  // Path, Domain and Expires are not secret. Several cookies arrive joined with commas.
  if (name === 'set-cookie') return value.split(/,(?=\s*[^;,\s]+=)/).map((c) => afterEquals(c.split(';')[0]!));
  return [value.replace(/^\w+\s+/, '')];
}
