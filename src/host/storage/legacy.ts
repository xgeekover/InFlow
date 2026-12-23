import { existsSync, renameSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Limits } from '../../shared/ipc.ts';
import { openDatabase } from './database.ts';

/**
 * Version 1 had another name and with it another folder. The first start takes a copy of what is
 * there; the old file stays as it is. Passwords come along as well, but most systems let only the
 * app that saved them read them, so they may have to be entered again. Throws when it cannot be
 * read, and leaves nothing behind.
 */
export function adoptOldDatabase(file: string, old: string): boolean {
  if (existsSync(file) || !existsSync(old)) return false;
  const part = `${file}.part`;
  rmSync(part, { force: true });
  try {
    copy(old, part);
    // Here, where a failure still leaves the way free for a new database.
    openDatabase(part).db.close();
    renameSync(part, file);
  } catch (e) {
    for (const end of ['', '-wal', '-shm']) rmSync(`${part}${end}`, { force: true });
    throw e;
  }
  return true;
}

function copy(old: string, part: string) {
  const from = new DatabaseSync(old, { readOnly: true });
  try {
    from.prepare('VACUUM INTO ?').run(part);
  } finally {
    from.close();
  }
  const db = new DatabaseSync(part);
  try {
    // The default path of a virtual OPC UA server had the name of the app. It keeps its address.
    db.exec(`UPDATE channels SET virtual_config = json_set(virtual_config, '$.path', '/UA/Workbench')
      WHERE protocol = 'opcua' AND json_valid(virtual_config) AND coalesce(json_extract(virtual_config, '$.path'), '') = ''`);
    // Runs had no limit there, so the new one must not remove any behind the user's back.
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number };
    const { keepRuns } = Limits.parse({});
    if (n > keepRuns / 2)
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('limits', ?)").run(
        JSON.stringify(Limits.parse({ keepRuns: Math.min(n + keepRuns, 1_000_000) })),
      );
  } finally {
    db.close();
  }
}
