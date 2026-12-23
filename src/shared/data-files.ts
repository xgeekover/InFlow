import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** The database in a data folder. A folder from before the app was renamed keeps the old name. */
export function databaseFile(dataDir: string): string {
  const former = join(dataDir, 'flowcraft.db');
  return existsSync(former) ? former : join(dataDir, 'inflow.db');
}
