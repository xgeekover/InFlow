import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Plugin } from '../../sdk/plugin';
import { PluginFile } from '../../src/core/plugin.ts';
import type { ProtocolAdapter } from '../../src/core/port.ts';

// Checked by the compiler: what the SDK describes and what the app calls are the same, both ways.
type Code = Omit<ProtocolAdapter, 'manifest'>;
const toApp = (p: Plugin): Code => p;
const toSdk = (p: Code): Plugin => p;

it('describes the plugins that the app takes', () => {
  expect([toApp, toSdk]).toHaveLength(2);
  const example = join(import.meta.dirname, '../../sdk/examples/modbus/plugin.json');
  const file = PluginFile.parse(JSON.parse(readFileSync(example, 'utf8')));
  expect(file.name).toBe('modbus');
});
