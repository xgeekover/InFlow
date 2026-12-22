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

const MAX_READ = 100 * 1024 * 1024;
const MAX_LIST = 10_000;
/** A workbook is unpacked in memory, so it has to stay well below a text file. */
const MAX_WORKBOOK = 20 * 1024 * 1024;

/** Files of workflows. Nothing outside the chosen folder can be reached, not even through a link. */
export class FileStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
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
        return this.write(await this.place(r.path), r);
      case 'append':
        return this.append(await this.place(r.path), r);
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
        if (r.operation === 'copy') await copyFile(from, to, constants.COPYFILE_FICLONE);
        else await rename(from, to);
        return { path: r.target };
      }
      case 'delete': {
        const path = await this.place(r.path);
        // Only files: a mistake in a template must not empty a whole folder.
        if ((await stat(path)).isDirectory()) throw new Error(`The path is a folder: ${r.path}`);
        await rm(path);
        return { path: r.path };
      }
    }
  }

  private async read(path: string, r: FileRequest): Promise<unknown> {
    const { size } = await stat(path);
    const limit = r.format === 'xlsx' ? MAX_WORKBOOK : MAX_READ;
    if (size > limit) throw new Error(`The file is larger than ${limit / 1024 / 1024} MB: ${r.path}`);
    if (r.format === 'xlsx') {
      const { readSheet } = await import('read-excel-file/node');
      return fromRows((await readSheet(path)) as unknown[][], r.header);
    }
    const text = decode(await readFile(path), r.encoding);
    if (r.format === 'json') return JSON.parse(text);
    if (r.format === 'csv') return fromRows(parseCsv(text, r.delimiter), r.header);
    return text;
  }

  private async write(path: string, r: FileRequest): Promise<unknown> {
    await mkdir(dirname(path), { recursive: true });
    // Written beside it and moved into place, so nobody ever reads half a file.
    const part = `${path}.${process.pid}-${Math.random().toString(36).slice(2)}.part`;
    let rows = 0;
    try {
      if (r.format === 'xlsx') rows = await writeWorkbook(part, r);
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
      const before = (await this.read(path, r)) as unknown[];
      const added = Array.isArray(r.content) ? r.content : [r.content];
      return this.write(path, { ...r, content: [...before, ...added] });
    }
    let columns: string[] = [];
    if (r.format === 'csv' && r.header) {
      const text = decode(await head(path), r.encoding);
      columns = parseCsv(`${text.split(/\r?\n/, 1)[0]!}\n`, r.delimiter)[0] ?? [];
    }
    const made = encodeContent(r, columns);
    await appendFile(path, made.bytes);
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
  if (r.encoding === 'euc-kr') return { bytes: iconv.encode(text, 'cp949'), rows };
  return { bytes: Buffer.from(r.encoding === 'utf8bom' && !columns ? `\ufeff${text}` : text), rows };
}

async function writeWorkbook(path: string, r: FileRequest): Promise<number> {
  const { default: write } = await import('write-excel-file/node');
  const table = toRows(r.content);
  const cell = (v: unknown) => {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number' && Number.isFinite(v)) return { type: Number, value: v };
    if (typeof v === 'boolean') return { type: Boolean, value: v };
    // Always as text, so a value that begins with `=` never becomes a formula.
    return { type: String, value: (typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, 32_000) };
  };
  const rows = table.rows.map((row) => row.map(cell));
  const header = r.header && table.columns.length > 0;
  const all = header ? [table.columns.map((c) => ({ type: String, value: c, fontWeight: 'bold' })), ...rows] : rows;
  await write([{ data: all as never, sheet: 'Sheet1' }]).toFile(path);
  return rows.length;
}
