/** RFC 4180 with a free choice of delimiter. */
export function parseCsv(text: string, delimiter = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let begun = false;
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (body[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"' && field === '') {
      quoted = true;
      begun = true;
    } else if (body.startsWith(delimiter, i)) {
      row.push(field);
      field = '';
      begun = true;
      i += delimiter.length - 1;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && body[i + 1] === '\n') i++;
      if (begun || field !== '') rows.push([...row, field]);
      row = [];
      field = '';
      begun = false;
    } else field += ch;
  }
  if (quoted) throw new Error('The CSV file ends inside a quoted value');
  if (begun || field !== '') rows.push([...row, field]);
  return rows;
}

const text = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
};

export function formatCsv(rows: unknown[][], delimiter = ','): string {
  return rows
    .map((r) =>
      r
        .map((v) => {
          const s = text(v);
          return s.includes(delimiter) || /["\r\n]/.test(s) || s !== s.trim() ? `"${s.replaceAll('"', '""')}"` : s;
        })
        .join(delimiter),
    )
    .map((line) => `${line}\r\n`)
    .join('');
}

/** Objects become rows under a header; arrays are rows as they are. */
export function toRows(value: unknown, columns: string[] = []): { columns: string[]; rows: unknown[][] } {
  const list = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  const names = [...columns];
  const known = new Set(names);
  for (const item of list)
    if (item !== null && typeof item === 'object' && !Array.isArray(item))
      for (const k of Object.keys(item))
        if (!known.has(k)) {
          known.add(k);
          names.push(k);
        }
  return {
    columns: names,
    rows: list.map((item) =>
      Array.isArray(item)
        ? item
        : item !== null && typeof item === 'object'
          ? names.map((n) => (item as Record<string, unknown>)[n])
          : [item],
    ),
  };
}

export function fromRows(rows: unknown[][], header: boolean): unknown[] {
  if (!header) return rows;
  const [names = [], ...rest] = rows;
  return rest.map((r) => Object.fromEntries(names.map((n, i) => [text(n) || `column${i + 1}`, r[i] ?? null])));
}
