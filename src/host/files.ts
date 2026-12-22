import { constants } from 'node:fs';
import {
  appendFile,
  copyFile,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import iconv from 'iconv-lite';
import { formatCsv, fromRows, parseCsv, toRows } from '../core/csv.ts';
import { globMatch } from '../core/glob.ts';
import type { FileRequest } from '../engine/services.ts';
import { type LockFiles, Locks } from './locks.ts';

const MAX_READ = 100 * 1024 * 1024;
const MAX_LIST = 10_000;
/** A workbook is unpacked in memory, so it has to stay well below a text file. */
const MAX_WORKBOOK = 20 * 1024 * 1024;

const alone = new Locks();

/** Files of workflows. Nothing outside the chosen folder can be reached, not even through a link. */
export class FileStore {
  private readonly root: string;
  private readonly maxParsed: number;
  private readonly lock: LockFiles;

  /** `maxParsed` limits files that are taken apart into rows and values. Plain text may be larger. */
  constructor(root: string, maxParsed = MAX_READ, lock: LockFiles = (paths) => alone.take(paths)) {
    this.root = root;
    this.maxParsed = maxParsed;
    this.lock = lock;
  }
  /** Changes of the same file wait for each other, or the rows of one would replace those of another. */
  private async locked<T>(paths: string[], work: () => Promise<T>): Promise<T> {
    // Systems that do not tell upper from lower case have one file for both.
    const names = process.platform === 'linux' ? paths : paths.map((p) => p.toLowerCase());
    const release = await this.lock([...new Set(names)]);
    try {
      return await work();
    } finally {
      release();
    }
  }

  /** The real place of a path, which must lie inside the folder. */
  private async place(path: string): Promise<string> {
    if (!this.root) throw new Error('Choose a folder for files in the settings first');
    const clean = path.trim();
    if (!clean) throw new Error('A file name is required');
    if (clean.includes('\0')) throw new Error('The file name is not valid');
    await mkdir(this.root, { recursive: true });
    const root = await realpath(this.root);
    const wanted = resolve(root, clean);
    const inside = (p: string) => {
      const way = relative(root, p);
      return way === '' || (!isAbsolute(way) && way !== '..' && !way.startsWith(`..${sep}`));
    };
    if (!inside(wanted)) throw new Error('The path leaves the folder for files');
    // Links are followed for the deepest part that exists; the rest cannot be a link yet.
    let existing = wanted;
    const rest: string[] = [];
    for (;;) {
      try {
        const real = join(await realpath(existing), ...rest);
        if (!inside(real)) throw new Error('The path leaves the folder for files');
        return real;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        // A broken link would be followed on write, to wherever it points.
        if (await isLink(existing)) throw new Error('The path is a broken link');
        rest.unshift(basename(existing));
        existing = dirname(existing);
      }
    }
  }

  async run(request: FileRequest): Promise<unknown> {
    try {
      return await this.perform({ ...request, content: structured(request) });
    } catch (e) {
      const { code, message } = e as NodeJS.ErrnoException;
      // Driver texts carry the full path of this PC, which does not belong in a report.
      const plain: Record<string, string> = {
        ENOENT: 'The file does not exist',
        EACCES: 'Access to the file was denied',
        EPERM: 'Access to the file was denied',
        EBUSY: 'The file is in use by another program',
        ENOSPC: 'The disk is full',
        EISDIR: 'The path is a folder',
        EEXIST: 'The file already exists',
      };
      throw new Error(code && plain[code] ? `${plain[code]}: ${request.path}` : message);
    }
  }

  private async perform(r: FileRequest): Promise<unknown> {
    switch (r.operation) {
      case 'read':
        return this.read(await this.place(r.path), r);
      case 'write':
      case 'append': {
        const path = await this.place(r.path);
        return this.locked([path], () => (r.operation === 'write' ? this.write(path, r) : this.append(path, r)));
      }
      case 'exists': {
        const found = await stat(await this.place(r.path)).catch(() => null);
        return { exists: found !== null, size: found?.size ?? 0 };
      }
      case 'list':
        return this.list(r.path);
      case 'copy':
      case 'move': {
        const [from, to] = [await this.place(r.path), await this.place(r.target)];
        await mkdir(dirname(to), { recursive: true });
        await this.locked([from, to], () =>
          r.operation === 'copy' ? copyFile(from, to, constants.COPYFILE_FICLONE) : rename(from, to),
        );
        return { path: r.target };
      }
      case 'delete': {
        const path = await this.place(r.path);
        // Only files: a mistake in a template must not empty a whole folder.
        if ((await stat(path)).isDirectory()) throw new Error(`The path is a folder: ${r.path}`);
        await this.locked([path], () => rm(path));
        return { path: r.path };
      }
    }
  }

  private async read(path: string, r: FileRequest): Promise<unknown> {
    const { size } = await stat(path);
    const most = r.format === 'xlsx' ? MAX_WORKBOOK : MAX_READ;
    const limit = r.format === 'text' ? most : Math.min(most, this.maxParsed);
    if (size > limit)
      throw new Error(
        `The file is larger than ${Math.floor(limit / 1024 / 1024)} MB, which is all that ${
          limit < most ? 'the memory set for workflows allows' : 'can be read'
        }: ${r.path}`,
      );
    if (r.format === 'xlsx') {
      const { readSheet } = await import('read-excel-file/node');
      const rows = (await readSheet(path)) as unknown[][];
      return fromRows(
        rows.map((row) => row.map((v) => (v instanceof Date ? v.toISOString() : v))),
        r.header,
      );
    }
    const text = decode(await readFile(path), r.encoding);
    if (r.format === 'json') return JSON.parse(text);
    if (r.format === 'csv') return fromRows(parseCsv(text, r.delimiter), r.header);
    return text;
  }

  private async write(path: string, r: FileRequest, book?: Book): Promise<unknown> {
    await mkdir(dirname(path), { recursive: true });
    // Written beside it and moved into place, so nobody ever reads half a file.
    const part = `${path}.${process.pid}-${Math.random().toString(36).slice(2)}.part`;
    let rows = 0;
    try {
      if (r.format === 'xlsx') rows = await writeWorkbook(part, book ?? newBook(r));
      else {
        const made = encodeContent(r);
        rows = made.rows;
        await writeFile(part, made.bytes);
      }
      const file = await open(part, 'r+');
      await file.sync();
      await file.close();
      await rename(part, path);
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
    return { path: r.path, rows, size: (await stat(path)).size };
  }

  private async append(path: string, r: FileRequest): Promise<unknown> {
    const existing = await stat(path).catch(() => null);
    if (!existing || existing.size === 0) return this.write(path, r);
    if (r.format === 'json') throw new Error('JSON files cannot be added to. Write the whole file.');
    if (r.format === 'xlsx') {
      if (existing.size > MAX_WORKBOOK)
        throw new Error(`The file is larger than ${MAX_WORKBOOK / 1024 / 1024} MB: ${r.path}`);
      return this.write(path, r, await longerBook(path, r));
    }
    let columns: string[] = [];
    if (r.format === 'csv' && r.header) columns = firstRow(decode(await head(path), r.encoding), r.delimiter);
    const made = encodeContent(r, columns);
    // Other programs often leave out the end of the last line, and a row must not become part of it.
    const open = r.format === 'csv' && !(await endsLine(path, existing.size));
    await appendFile(path, open ? Buffer.concat([Buffer.from('\r\n'), made.bytes]) : made.bytes);
    return { path: r.path, rows: made.rows, size: (await stat(path)).size };
  }

  /** `orders/*.csv` lists the files of one folder that match. */
  private async list(pattern: string): Promise<unknown> {
    const clean = pattern.trim().replaceAll('\\', '/') || '*';
    const cut = clean.lastIndexOf('/');
    const [folder, name] = cut < 0 ? ['.', clean] : [clean.slice(0, cut) || '.', clean.slice(cut + 1)];
    if (folder.includes('*')) throw new Error('Only the file name can contain *');
    const dir = await this.place(folder);
    const found = [];
    for (const f of await readdir(dir, { withFileTypes: true })) {
      if (!f.isFile() || !globMatch(name || '*', f.name)) continue;
      const s = await stat(join(dir, f.name));
      found.push({
        name: f.name,
        path: folder === '.' ? f.name : `${folder}/${f.name}`,
        size: s.size,
        modifiedAt: s.mtimeMs,
      });
      if (found.length >= MAX_LIST) break;
    }
    return found.sort((a, b) => (a.name < b.name ? -1 : 1));
  }
}

/** A table that arrives as JSON text, for example out of a variable, is meant as a table. */
function structured({ format, content }: FileRequest): unknown {
  if (format === 'text' || typeof content !== 'string' || !/^\s*[[{]/.test(content)) return content;
  try {
    return JSON.parse(content);
  } catch {
    return content;
  }
}

async function isLink(path: string): Promise<boolean> {
  const { lstat } = await import('node:fs/promises');
  return lstat(path).then(
    (s) => s.isSymbolicLink(),
    () => false,
  );
}
/** A quoted name may contain a line break, but the end of what was read may be in the middle of a row. */
function firstRow(text: string, delimiter: string): string[] {
  try {
    return parseCsv(text, delimiter)[0] ?? [];
  } catch {
    return parseCsv(`${text.split(/\r?\n/, 1)[0]!}\n`, delimiter)[0] ?? [];
  }
}
async function endsLine(path: string, size: number): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    const { buffer } = await file.read(Buffer.alloc(1), 0, 1, size - 1);
    return buffer[0] === 0x0a || buffer[0] === 0x0d;
  } finally {
    await file.close();
  }
}
async function head(path: string): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

const decode = (bytes: Buffer, encoding: FileRequest['encoding']): string =>
  encoding === 'euc-kr' ? iconv.decode(bytes, 'cp949') : bytes.toString('utf8').replace(/^\ufeff/, '');

function encodeContent(r: FileRequest, columns?: string[]): { bytes: Buffer; rows: number } {
  let text: string;
  let rows = 0;
  // Text that is no table is taken as finished CSV.
  if (r.format === 'csv' && typeof r.content !== 'string') {
    const table = toRows(r.content, columns ?? []);
    rows = table.rows.length;
    const named = r.header && table.columns.length > 0;
    if (columns && columns.length > 0 && table.columns.length > columns.length)
      throw new Error(`The file has no column ${table.columns.slice(columns.length).join(', ')}`);
    text = formatCsv(named && !columns ? [table.columns, ...table.rows] : table.rows, r.delimiter);
  } else if (r.format === 'json') text = `${JSON.stringify(r.content ?? null, null, 2)}\n`;
  else text = typeof r.content === 'string' ? r.content : (JSON.stringify(r.content) ?? '');
  if (r.encoding === 'euc-kr') {
    const bytes = iconv.encode(text, 'cp949');
    if (iconv.decode(bytes, 'cp949') !== text)
      throw new Error('The content has characters that EUC-KR does not have. Use UTF-8 for this file.');
    return { bytes, rows };
  }
  return { bytes: Buffer.from(r.encoding === 'utf8bom' && !columns ? `\ufeff${text}` : text), rows };
}

interface Book {
  sheet: string;
  rows: ({ value: unknown; type?: unknown; format?: string; fontWeight?: 'bold' } | null)[][];
  /** How many of the rows are new. */
  added: number;
}
const cell = (v: unknown) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return { type: Number, value: v };
  if (typeof v === 'boolean') return { type: Boolean, value: v };
  // Always as text, so a value that begins with `=` never becomes a formula.
  return { type: String, value: (typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, 32_000) };
};
const title = (name: string) => ({ type: String, value: name, fontWeight: 'bold' as const });

function newBook(r: FileRequest): Book {
  const table = toRows(r.content);
  const rows = table.rows.map((row) => row.map(cell));
  const header = r.header && table.columns.length > 0;
  return {
    sheet: 'Sheet1',
    rows: header ? [table.columns.map(title), ...rows] : rows,
    added: rows.length,
  };
}
/** What is there already is written again, so only a book that loses nothing by that is taken. */
async function longerBook(path: string, r: FileRequest): Promise<Book> {
  const { default: readBook } = await import('read-excel-file/node');
  const sheets = await readBook(path, { detailed: true });
  const [first] = sheets;
  if (!first || sheets.length > 1)
    throw new Error('Rows can only be added to a workbook with a single sheet. Write to a file of its own.');
  if (first.mergedCells.length > 0 || (await hasFormulas(path)))
    throw new Error('The workbook has formulas or merged cells, which would be lost. Write to a file of its own.');
  const before = first.cells.map((row, i) =>
    row.map((c) => {
      const { value, format } = c ?? { value: null };
      if (value === null || value === undefined || value === '') return null;
      if (value instanceof Date) return { type: Date, value, format: format ?? 'yyyy-mm-dd hh:mm:ss' };
      const made = r.header && i === 0 ? title(String(value)) : cell(value)!;
      return format && typeof value === 'number' ? { ...made, format } : made;
    }),
  );
  const names = r.header ? (first.cells[0] ?? []).map((c) => String(c?.value ?? '')) : [];
  const table = toRows(r.content, names);
  if (r.header) before[0] = table.columns.map(title);
  const added = table.rows.map((row) => row.map(cell));
  return { sheet: first.sheet, rows: [...before, ...added], added: added.length };
}
/** Looked for in the file itself: one that was never calculated reads like an empty cell. */
async function hasFormulas(path: string): Promise<boolean> {
  const { unzipSync } = await import('fflate');
  const sheets = unzipSync(await readFile(path), { filter: (f) => /^xl\/worksheets\/[^/]+\.xml$/.test(f.name) });
  return Object.values(sheets).some((xml) => /<(\w+:)?f[\s/>]/.test(Buffer.from(xml).toString('latin1')));
}
async function writeWorkbook(path: string, book: Book): Promise<number> {
  const { default: write } = await import('write-excel-file/node');
  await write([{ data: book.rows as never, sheet: book.sheet }]).toFile(path);
  return book.added;
}
