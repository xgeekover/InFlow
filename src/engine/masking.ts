export const SENSITIVE_HEADER =
  /^(authorization|proxy-authorization|cookie|set-cookie|.*(api[-_]?key|token|secret|password).*)$/i;

/** Hides the values of headers that carry credentials. */
export function maskHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, SENSITIVE_HEADER.test(k) ? '***' : v]));
}

/** Removes credentials from anything that leaves the endpoint: traces, errors, results. */
export class Masker {
  private readonly secrets: string[];

  constructor(secrets: string[]) {
    // Very short values would blank out ordinary text.
    this.secrets = [...new Set(secrets.filter((s) => s.length >= 4))].sort((a, b) => b.length - a.length);
  }
  text(value: string): string {
    let out = value;
    for (const s of this.secrets) out = out.replaceAll(s, '***');
    return out;
  }
  /** Hides stored secrets only, so that a later step can still use a cookie or token it was given. */
  secretsIn(headers: Record<string, string>): Record<string, string> {
    return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, this.text(v)]));
  }
  headers(headers: Record<string, string>): Record<string, string> {
    return Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k, SENSITIVE_HEADER.test(k) ? '***' : this.text(v)]),
    );
  }
  value(value: unknown): unknown {
    if (this.secrets.length === 0 || value === null || value === undefined) return value;
    if (typeof value === 'string') return this.text(value);
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((v) => this.value(v));
    if (value instanceof Date) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.value(v)]));
  }
}
