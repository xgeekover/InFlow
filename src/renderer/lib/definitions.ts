import type { AdapterManifest } from '../../core/port.ts';
import { useEntities, useManifests } from './queries.ts';

/** Everything the editors refer to, with lookups by id. */
export function useDefinitions() {
  const systems = useEntities('systems').items;
  const channels = useEntities('channels').items;
  const interfaces = useEntities('interfaces').items;
  const schemas = useEntities('schemas').items;
  const mappings = useEntities('mappings').items;
  const environments = useEntities('environments').items;
  const manifests = useManifests();
  const channel = (id: string) => channels.find((c) => c.id === id);
  const systemName = (id: string) => systems.find((s) => s.id === id)?.name ?? '';
  const manifestOf = (channelId: string): AdapterManifest | undefined =>
    manifests.find((m) => m.protocol === channel(channelId)?.protocol);
  const channelOptions = channels
    .map((c) => ({ value: c.id, label: `${systemName(c.systemId)} / ${c.name}` }))
    .sort((a, b) => a.label.localeCompare(b.label));
  return {
    systems,
    channels,
    interfaces,
    schemas,
    mappings,
    environments,
    manifests,
    channel,
    systemName,
    manifestOf,
    channelOptions,
  };
}
export type Defs = ReturnType<typeof useDefinitions>;
