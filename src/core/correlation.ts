import type { Channel } from '../shared/model.ts';
import { getPath, setPath } from './path.ts';
import { toText } from './template.ts';

/** The correlation ID that a message carries, in the place where its channel keeps it. */
export function correlationOf(channel: Channel, headers: Record<string, string>, payload: unknown): string {
  const { source, key } = channel.correlation;
  if (source === 'none') return '';
  if (source === 'payload') return toText(getPath(payload, key));
  const wanted = key.toLowerCase();
  for (const k in headers) if (k.toLowerCase() === wanted) return headers[k]!;
  return '';
}

/** Puts the ID where the channel keeps it, unless the message has one already. `headers` is changed in place. */
export function attachCorrelation(
  channel: Channel,
  canCarryHeaders: boolean,
  id: string,
  headers: Record<string, string>,
  payload: unknown,
): unknown {
  const { source, key } = channel.correlation;
  if (!id) return payload;
  if (source === 'header' && canCarryHeaders && headers[key] === undefined) headers[key] = id;
  if (
    source !== 'payload' ||
    payload === null ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    getPath(payload, key) !== undefined
  )
    return payload;
  const copy = structuredClone(payload);
  setPath(copy as Record<string, unknown>, key, id);
  return copy;
}
