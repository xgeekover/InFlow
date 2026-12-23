import { z } from 'zod';
import type { AdapterManifest, Config } from './port.ts';
import { renderValue } from './template.ts';

/** What a plugin says about itself. It is data, so nothing of a plugin runs before it is switched on. */
const Text = z.object({ ko: z.string().max(200), en: z.string().max(200) });
const Field = z.object({
  key: z.string().regex(/^[A-Za-z][\w-]{0,59}$/),
  label: Text,
  type: z.enum(['string', 'text', 'number', 'boolean', 'select', 'secret']),
  required: z.boolean().optional(),
  default: z.union([z.string().max(4000), z.number(), z.boolean()]).optional(),
  options: z.array(z.string().max(200)).max(200).optional(),
  placeholder: z.string().max(200).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});
const Operation = z.object({
  name: z.string().regex(/^[A-Za-z][\w-]{0,59}$/),
  label: Text,
  actors: z.array(z.enum(['peer', 'system'])).min(1),
  params: z.array(Field).max(50).default([]),
  addressLabel: Text.optional(),
  addressPlaceholder: z.string().max(200).optional(),
  hasPayload: z.boolean(),
});

export const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{1,30}$/;
export const PluginFile = z.object({
  /** Also decides the name of its protocol: `x-<name>`. */
  name: z.string().regex(PLUGIN_NAME),
  version: z.string().min(1).max(40),
  label: z.string().min(1).max(60),
  description: z.string().max(1000).default(''),
  author: z.string().max(200).default(''),
  /** One file with everything in it. Other files cannot be imported. */
  entry: z
    .string()
    .regex(/^[\w-]+\.mjs$/)
    .default('index.mjs'),
  adapter: z.object({
    simulator: z.enum(['server', 'client', 'none']).default('none'),
    sharedMedium: z.boolean().default(false),
    headers: z.boolean().default(false),
    payload: z.enum(['bytes', 'native']).default('bytes'),
    reply: z.enum(['return', 'send']).default('return'),
    systemOperation: z.string().max(60).default(''),
    source: z
      .object({
        kind: z.enum(['log', 'push', 'poll']),
        partitions: z.boolean().default(false),
        listens: z.boolean().default(false),
        connects: z.boolean().default(true),
        waits: z.boolean().default(true),
        paces: z.boolean().optional(),
        addressKey: z.string().max(60).optional(),
        named: z.boolean().optional(),
      })
      .optional(),
    clientFields: z.array(Field).max(50).default([]),
    simulatorFields: z.array(Field).max(50).default([]),
    operations: z.array(Operation).min(1).max(50),
  }),
  /** Client settings that reach the simulator, as templates over its settings: `{"port": "{{port}}"}`. */
  peer: z.record(z.string(), z.union([z.string().max(1000), z.number(), z.boolean()])).default({}),
});
export type PluginFile = z.infer<typeof PluginFile>;

/** Travels with a connection to the Worker that loads the code. */
export interface PluginRef {
  file: string;
  sha256: string;
  manifest: AdapterManifest;
}

export const protocolOf = (name: string) => `x-${name}`;
export const manifestOf = (p: PluginFile): AdapterManifest => ({
  ...p.adapter,
  protocol: protocolOf(p.name),
  label: p.label,
});
export function pluginPeer(p: PluginFile, simulator: Config): Config {
  return Object.fromEntries(
    Object.entries(p.peer).map(([k, v]) => [
      k,
      typeof v === 'string' ? (renderValue(v, simulator as never) as Config[string]) : v,
    ]),
  );
}
