import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { databaseFile } from '../../src/shared/data-files.ts';

it.each(['inflow.db', 'flowcraft.db'])('a folder with %s goes on with that file', (name) => {
  const dir = mkdtempSync(join(tmpdir(), 'names-'));
  expect(databaseFile(dir)).toBe(join(dir, 'inloop.db'));
  writeFileSync(join(dir, name), '');
  expect(databaseFile(dir)).toBe(join(dir, name));
});
