import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { drizzle, type SqliteRemoteDatabase } from 'drizzle-orm/sqlite-proxy';
import * as schema from './schema.ts';

export type Orm = SqliteRemoteDatabase<typeof schema>;

/** The folder is next to `src` in the repository and next to `out` inside the packaged app. */
function migrationsDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = join(dir, 'drizzle');
    if (existsSync(join(candidate, 'meta', '_journal.json'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new Error('The drizzle folder is missing');
    dir = parent;
  }
}

function migrate(db: DatabaseSync) {
  const dir = migrationsDir();
  const journal = JSON.parse(readFileSync(join(dir, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version > journal.entries.length) throw new Error('The database was made by a newer version of the app');
  for (let i = version; i < journal.entries.length; i++) {
    const sql = readFileSync(join(dir, `${journal.entries[i]!.tag}.sql`), 'utf8');
    db.exec('BEGIN');
    try {
      for (const statement of sql.split('--> statement-breakpoint')) db.exec(statement);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

export function openDatabase(file: string): { db: DatabaseSync; orm: Orm } {
  const db = new DatabaseSync(file);
  db.exec(
    'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
  );
  migrate(db);
  const orm = drizzle(
    async (sql, params, method) => {
      const statement = db.prepare(sql);
      const values = params as SQLInputValue[];
      if (method === 'run') {
        statement.run(...values);
        return { rows: [] };
      }
      // Drizzle's proxy expects column arrays, in the order of the select.
      statement.setReturnArrays(true);
      if (method === 'get') return { rows: statement.get(...values) as unknown as unknown[] };
      return { rows: statement.all(...values) as unknown as unknown[][] };
    },
    { schema },
  );
  return { db, orm };
}
