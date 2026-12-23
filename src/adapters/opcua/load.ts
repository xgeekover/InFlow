import dns from 'node:dns';
import { hostname } from 'node:os';
import type { ProtocolAdapter } from '../../core/port.ts';

/**
 * Two parts of the library ask the network for the full name of this PC as soon as they are loaded.
 * Where nobody answers, as on a Mac that is offline, that takes half a minute, and a Worker cannot
 * end before. Without an answer they take the plain host name, so they get none.
 */
export async function loadOpcua(): Promise<ProtocolAdapter> {
  const { lookup } = dns;
  dns.lookup = ((name: string, ...rest: unknown[]) => {
    const done = rest.at(-1) as (e: Error) => void;
    // Only they ask for this name in this way. Whatever else is looked up meanwhile gets its answer.
    if (name === hostname() && (rest[0] as dns.LookupOptions).hints === dns.ADDRCONFIG) done(new Error('Not asked'));
    else (lookup as (...args: unknown[]) => void)(name, ...rest);
  }) as typeof lookup;
  try {
    return (await import('./adapter.ts')).opcuaAdapter;
  } finally {
    dns.lookup = lookup;
  }
}
