import dns from 'node:dns';
import { hostname } from 'node:os';
import type { ProtocolAdapter } from '../../core/port.ts';

let loading: Promise<ProtocolAdapter> | undefined;

/** Once in a Worker, because two at the same time would each put back what the other has changed. */
export function loadOpcua(): Promise<ProtocolAdapter> {
  loading ??= load();
  return loading;
}

/**
 * Two parts of the library ask the network for the full name of this PC as soon as they are loaded.
 * Where nobody answers, as on a Mac that is offline, that takes half a minute, and a Worker cannot
 * end before. Without an answer they take the plain host name, so they get none.
 */
async function load(): Promise<ProtocolAdapter> {
  const { lookup } = dns;
  dns.lookup = ((name: string, options: unknown, ...rest: unknown[]) => {
    if (name === hostname() && isTheirs(options)) (rest[0] as (e: Error) => void)(new Error('Not asked'));
    else (lookup as (...args: unknown[]) => void)(name, options, ...rest);
  }) as typeof lookup;
  try {
    return (await import('./adapter.ts')).opcuaAdapter;
  } finally {
    dns.lookup = lookup;
  }
}
/** A connection to this PC by its name looks the name up as well, but says more about what it wants. */
function isTheirs(options: unknown): boolean {
  if (typeof options !== 'object' || options === null) return false;
  return Object.keys(options).join() === 'hints' && (options as dns.LookupOptions).hints === dns.ADDRCONFIG;
}
