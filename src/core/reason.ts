/** What went wrong, in words. A name with several addresses fails with one error for each and no text of its own. */
export function reasonOf(e: unknown): string {
  const { message, errors } = (e ?? {}) as { message?: string; errors?: unknown };
  if (message) return message;
  return Array.isArray(errors) && errors.length > 0 ? [...new Set(errors.map(reasonOf))].join('; ') : String(e);
}
