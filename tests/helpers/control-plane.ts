import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MANIFESTS, peerConfig } from '../../src/adapters/registry.ts';
import { ControlPlane } from '../../src/host/control-plane.ts';
import { DataPlane } from '../../src/host/data-plane.ts';
import { startStorage } from '../../src/host/storage-client.ts';
import {
  type EventName,
  type Events,
  REQUESTS,
  type RequestInput,
  type RequestName,
  type Responses,
} from '../../src/shared/ipc.ts';
import type { EntityKind, EntityOf } from '../../src/shared/model.ts';

/** The whole engine process, minus Electron. */
export async function startControlPlane(dir = mkdtempSync(join(tmpdir(), 'wb-'))) {
  const events: { name: EventName; data: unknown }[] = [];
  const waiting: (() => void)[] = [];
  const secrets = new Map<string, string>();
  const { storage, stop } = startStorage(join(dir, 'flowcraft.db'), () => {});
  let data!: DataPlane;
  const plane = new ControlPlane({
    storage,
    manifests: MANIFESTS,
    peerConfig,
    dataDir: dir,
    resolveSecrets: async (items) =>
      Object.fromEntries(items.flatMap((i) => (secrets.has(i.id) ? [[i.id, secrets.get(i.id)!]] : []))),
    sealSecret: async () => null,
    data: (events) => {
      data = new DataPlane(events);
      return data;
    },
    emit: (name, data) => {
      events.push({ name, data });
      for (const w of waiting.splice(0)) w();
    },
  });
  await plane.start();
  const invoke = <
    K extends Exclude<
      RequestName,
      'secret.save' | 'secret.status' | 'report.export' | 'plugin.install' | 'files.choose'
    >,
  >(
    name: K,
    input: RequestInput<K>,
  ): Promise<Responses[K]> =>
    (plane.handlers[name] as (i: unknown, s: AbortSignal) => Promise<Responses[K]>)(
      REQUESTS[name].parse(input),
      AbortSignal.timeout(60_000),
    );
  const save = <K extends EntityKind>(kind: K, value: Partial<EntityOf<K>>) =>
    invoke('entity.save', { kind, value: value as Record<string, unknown> });
  const finished = async (runId: string): Promise<Events['run.finished']> => {
    for (;;) {
      const found = events.find((e) => e.name === 'run.finished' && (e.data as Events['run.finished']).runId === runId);
      if (found) return found.data as Events['run.finished'];
      await new Promise<void>((r) => waiting.push(r));
    }
  };
  /** A workflow from start to end. */
  const workflow = async (workflowId: string, input: Record<string, unknown> = {}) => {
    const { runId } = await invoke('workflow.start', { workflowId, input });
    return { ...(await finished(runId)), ...(await invoke('run.get', { runId })) };
  };
  const execute = async (scenarioId: string, environmentId: string) => {
    const { runId } = await invoke('run.start', { scenarioId, environmentId });
    return { ...(await finished(runId)), ...(await invoke('run.get', { runId })) };
  };
  /** The sample factory on ports of its own, so test files can run side by side. */
  const installSample = async (offset: number) => {
    await invoke('sample.install', null);
    for (const c of await invoke('entity.list', { kind: 'channels' })) {
      const channel = c as EntityOf<'channels'>;
      const port = channel.virtualConfig?.port;
      if (typeof port === 'number')
        await save('channels', { ...channel, virtualConfig: { ...channel.virtualConfig, port: port + offset } });
    }
  };
  return {
    plane,
    data,
    storage,
    invoke,
    installSample,
    save,
    finished,
    execute,
    workflow,
    events,
    secrets,
    dir,
    stop: async () => {
      await plane.stop();
      await stop();
    },
  };
}
