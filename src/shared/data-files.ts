import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** The names that the app had before, latest first: its data folder, and the database in there. */
export const FORMER_NAMES = [
  { folder: 'InFlow', database: 'inflow.db' },
  { folder: 'FlowCraft', database: 'flowcraft.db' },
];

/** The database in a data folder. A folder from before the app was renamed keeps the old name. */
export function databaseFile(dataDir: string): string {
  const former = FORMER_NAMES.map((n) => join(dataDir, n.database)).find((file) => existsSync(file));
  return former ?? join(dataDir, 'inloop.db');
}
