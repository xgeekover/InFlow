import type { PluginRef } from '../core/plugin.ts';
import type { AdapterManifest, Config, ProtocolAdapter } from '../core/port.ts';
import { mariadbManifest, mssqlManifest, oracleManifest, postgresManifest } from './db/manifest.ts';
import { kafkaManifest, kafkaPeer } from './kafka/manifest.ts';
import { mqttManifest, mqttPeer } from './mqtt/manifest.ts';
import { opcuaManifest, opcuaPeer } from './opcua/manifest.ts';
import { loadPlugin } from './plugin.ts';
import { restManifest, restPeer } from './rest/manifest.ts';
import { tcpManifest, tcpPeer } from './tcp/manifest.ts';
import { websocketManifest, websocketPeer } from './websocket/manifest.ts';

export interface AdapterEntry {
  manifest: AdapterManifest;
  /** Client settings that reach the simulator started with this configuration. */
  peer?: (simulatorConfig: Config) => Config;
  /** The driver is loaded only inside the Worker that uses it. */
  load(): Promise<ProtocolAdapter>;
}

/** Adding a protocol means adding one line here. Nothing in `engine` changes. */
export const ADAPTERS: AdapterEntry[] = [
  { manifest: restManifest, peer: restPeer, load: async () => (await import('./rest/adapter.ts')).restAdapter },
  { manifest: tcpManifest, peer: tcpPeer, load: async () => (await import('./tcp/adapter.ts')).tcpAdapter },
  {
    manifest: websocketManifest,
    peer: websocketPeer,
    load: async () => (await import('./websocket/adapter.ts')).websocketAdapter,
  },
  { manifest: mqttManifest, peer: mqttPeer, load: async () => (await import('./mqtt/adapter.ts')).mqttAdapter },
  { manifest: opcuaManifest, peer: opcuaPeer, load: async () => (await import('./opcua/adapter.ts')).opcuaAdapter },
  { manifest: kafkaManifest, peer: kafkaPeer, load: async () => (await import('./kafka/adapter.ts')).kafkaAdapter },
  { manifest: postgresManifest, load: async () => (await import('./db/postgres.ts')).postgresAdapter },
  { manifest: mariadbManifest, load: async () => (await import('./db/mariadb.ts')).mariadbAdapter },
  { manifest: mssqlManifest, load: async () => (await import('./db/mssql.ts')).mssqlAdapter },
  { manifest: oracleManifest, load: async () => (await import('./db/oracle.ts')).oracleAdapter },
];

export const MANIFESTS: AdapterManifest[] = ADAPTERS.map((a) => a.manifest);

export function peerConfig(protocol: string, simulatorConfig: Config): Config {
  return ADAPTERS.find((a) => a.manifest.protocol === protocol)?.peer?.(simulatorConfig) ?? simulatorConfig;
}

/** For a connection as it reaches a Worker: built in, or a plugin with its code. */
export function loadFor(spec: { channel: { protocol: string }; plugin?: PluginRef }): Promise<ProtocolAdapter> {
  return spec.plugin ? loadPlugin(spec.plugin) : loadAdapter(spec.channel.protocol);
}

export async function loadAdapter(protocol: string): Promise<ProtocolAdapter> {
  const entry = ADAPTERS.find((a) => a.manifest.protocol === protocol);
  if (!entry) throw new Error(`Unknown protocol: ${protocol}`);
  return entry.load();
}
