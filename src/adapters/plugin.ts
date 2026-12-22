import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { PluginRef } from '../core/plugin.ts';
import type { ProtocolAdapter } from '../core/port.ts';

export const digest = (content: Uint8Array) => createHash('sha256').update(content).digest('hex');

/** Loads the code of a plugin, but only the very code that was switched on. Called in Workers alone. */
export async function loadPlugin(ref: PluginRef): Promise<ProtocolAdapter> {
  if (digest(readFileSync(ref.file)) !== ref.sha256)
    throw new Error(`The code of ${ref.manifest.label} has changed since it was installed. Install it again.`);
  const module = (await import(/* @vite-ignore */ pathToFileURL(ref.file).href)) as { default?: unknown };
  const code = module.default as Partial<ProtocolAdapter> | undefined;
  if (typeof code?.createClient !== 'function')
    throw new Error(`${ref.manifest.label} does not export createClient`);
  if (ref.manifest.simulator !== 'none' && typeof code.createSimulator !== 'function')
    throw new Error(`${ref.manifest.label} does not export createSimulator`);
  return { ...code, manifest: ref.manifest } as ProtocolAdapter;
}
