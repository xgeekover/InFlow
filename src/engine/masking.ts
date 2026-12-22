const SENSITIVE_HEADER =
  /^(authorization|proxy-authorization|cookie|set-cookie|.*(api[-_]?key|token|secret|password).*)$/i;
const HIDDEN = '***';
/** Session values are remembered for one run, but not without limit. */
const MAX_LEARNED = 500;

/** Hides the values of headers that carry credentials. */
export function maskHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, SENSITIVE_HEADER.test(k) ? HIDDEN : v]));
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
  private fixed = new Set<string>();
  private learned = new Set<string>();
  private ordered: string[] | null = null;
  private readonly parent: Masker | null;

  constructor(parent: Masker | null = null) {
    this.parent = parent;
  }
  /** `users` are the names a password is combined with, as in HTTP Basic. */
  add(secrets: string[], users: string[] = []): this {
    // Very short values would blank out ordinary text.
    for (const s of secrets) if (s.length >= 4) for (const form of formsOf(s, users)) this.fixed.add(form);
    this.ordered = null;
    return this;
  }
  /** Picks up cookies and tokens from headers, so that they are hidden wherever they are used later. */
  learn(headers: Record<string, string>) {
    for (const [name, value] of Object.entries(headers)) {
      if (!SENSITIVE_HEADER.test(name)) continue;
      const parts = /cookie$/i.test(name)
        ? value.split(/[;,]\s*/).map((p) => p.slice(p.indexOf('=') + 1))
        : [value.replace(/^\w+\s+/, '')];
      for (const part of parts) {
        if (part.length < 8 || this.learned.has(part) || /^\w{3} \w{3} \d|^\d+$/.test(part)) continue;
        this.learned.add(part);
        if (this.learned.size > MAX_LEARNED) this.learned.delete(this.learned.values().next().value!);
        this.ordered = null;
      }
    }
  }
  private get secrets(): string[] {
    this.ordered ??= [...this.fixed, ...this.learned].sort((a, b) => b.length - a.length);
    return this.ordered;
  }
  private get empty(): boolean {
    return this.secrets.length === 0 && (this.parent?.empty ?? true);
  }
  text(value: string): string {
    let out = this.parent ? this.parent.text(value) : value;
    for (const s of this.secrets) if (out.includes(s)) out = out.replaceAll(s, HIDDEN);
    return out;
  }
  headers(headers: Record<string, string>): Record<string, string> {
    return Object.fromEntries(Object.entries(maskHeaders(headers)).map(([k, v]) => [k, this.text(v)]));
  }
  value<T>(value: T): T {
    return this.empty ? value : (this.walk(value) as T);
  }
  private walk(value: unknown): unknown {
    if (typeof value === 'string') return this.text(value);
    if (typeof value === 'number') {
      const text = String(value);
      const masked = this.text(text);
      return masked === text ? value : masked;
    }
    if (value === null || typeof value !== 'object' || value instanceof Date) return value;
    if (Array.isArray(value)) return value.map((v) => this.walk(v));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.text(k), this.walk(v)]));
  }
}
