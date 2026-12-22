import { type AdapterManifest, correlates } from '../core/port.ts';
import type { Binding, Channel, FaultSpec, Side } from '../shared/model.ts';
import { untilAborted } from './abort.ts';
import type { JournalQuery } from './journal.ts';
import type { EndpointHandle, ExecuteRequest, ExecuteResult } from './types.ts';

/** Raised when a step asks a real system to do something only a simulator can do. */
export class RealSystemActs extends Error {
  constructor(channel: string) {
    super(`${channel} is a real system, so it has to act by itself`);
    this.name = 'RealSystemActs';
  }
}

/**
 * The one interface a scenario uses to reach a system. A real and a simulated system differ only
 * in which endpoints stand behind it, never in how a step is written.
 */
export class ChannelPort {
  readonly channel: Channel;
  readonly binding: Binding;
  readonly manifest: AdapterManifest;
  private readonly endpoint: (side: Side) => Promise<EndpointHandle>;

  constructor(
    channel: Channel,
    binding: Binding,
    manifest: AdapterManifest,
    endpoint: (side: Side) => Promise<EndpointHandle>,
  ) {
    this.channel = channel;
    this.binding = binding;
    this.manifest = manifest;
    this.endpoint = endpoint;
  }

  async execute(actor: Side, request: ExecuteRequest, signal: AbortSignal): Promise<ExecuteResult> {
    if (actor === 'system' && this.binding === 'real') throw new RealSystemActs(this.channel.name);
    return (await untilAborted(this.endpoint(actor), signal)).execute(request, signal);
  }

  /** Which messages show what the system received, emitted, or was sent. */
  observation(what: 'received' | 'emitted' | 'sent'): Pick<JournalQuery, 'side' | 'direction'> {
    if (what === 'sent') return { side: 'peer', direction: 'out' };
    if (what === 'emitted') return { side: 'peer', direction: 'in' };
    if (this.binding === 'virtual') return { side: 'system', direction: 'in' };
    if (this.manifest.sharedMedium) return { side: 'peer', direction: 'in' };
    throw new Error(`What ${this.channel.name} receives cannot be observed on a real ${this.manifest.label} system`);
  }

  /**
   * Where a delivery check starts counting. A simulator's own record is used when there is one,
   * because the receiving end does not see what was lost on the way.
   */
  origin(what: 'received' | 'emitted' | 'sent'): Pick<JournalQuery, 'side' | 'direction'> {
    if (what === 'emitted' && this.binding === 'virtual' && this.manifest.simulator !== 'none')
      return { side: 'system', direction: 'out' };
    return this.observation(what);
  }

  get correlates(): boolean {
    return correlates(this.manifest, this.channel, this.binding);
  }

  /** Faults act on the simulated system when there is one, otherwise on our own connection. */
  private get faultSide(): Side {
    return this.binding === 'virtual' && this.manifest.simulator !== 'none' ? 'system' : 'peer';
  }
  async injectFault(spec: FaultSpec): Promise<void> {
    await (await this.endpoint(this.faultSide)).injectFault(spec);
  }
  async clearFaults(): Promise<void> {
    await (await this.endpoint(this.faultSide)).clearFaults();
  }
}
