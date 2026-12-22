import type { FaultSpec } from '../shared/model.ts';
import { setPath } from './path.ts';

/** What the fault pipeline decided for one message. Nothing here knows about a protocol. */
export interface FaultDecision {
  delayMs: number;
  drop: boolean;
  copies: number;
  error: string | null;
  disconnectMs: number | null;
  corrupt: FaultSpec[];
  applied: string[];
}

export class FaultPipeline {
  private specs: { spec: FaultSpec; used: number }[] = [];
  private readonly random: () => number;

  constructor(random: () => number = Math.random) {
    this.random = random;
  }
  inject(spec: FaultSpec) {
    this.specs.push({ spec, used: 0 });
  }
  clear() {
    this.specs = [];
  }
  get active() {
    return this.specs.length;
  }

  decide(direction: 'in' | 'out'): FaultDecision {
    const d: FaultDecision = {
      delayMs: 0,
      drop: false,
      copies: 1,
      error: null,
      disconnectMs: null,
      corrupt: [],
      applied: [],
    };
    for (const entry of this.specs) {
      const { spec } = entry;
      if (spec.direction !== 'both' && spec.direction !== direction) continue;
      if (spec.limit > 0 && entry.used >= spec.limit) continue;
      if (spec.probability < 1 && this.random() >= spec.probability) continue;
      entry.used++;
      d.applied.push(spec.kind);
      if (spec.kind === 'delay') d.delayMs += spec.ms + Math.round(this.random() * spec.jitterMs);
      else if (spec.kind === 'drop') d.drop = true;
      else if (spec.kind === 'duplicate') d.copies += spec.copies;
      else if (spec.kind === 'error') d.error = spec.status;
      else if (spec.kind === 'disconnect') d.disconnectMs = Math.max(d.disconnectMs ?? 0, spec.ms);
      else d.corrupt.push(spec);
    }
    return d;
  }
}

/** Marks the extra copies of a duplicated message, so a check still counts it as sent once. */
export const COPY = 'copy';

/** Changes a decoded payload. `truncate` and `garble` turn it into broken text on purpose. */
export function corruptPayload(payload: unknown, specs: FaultSpec[], hex = false): unknown {
  let current = payload;
  for (const spec of specs) {
    if (spec.corruptMode === 'field') {
      if (current && typeof current === 'object') {
        const copy = structuredClone(current) as Record<string, unknown>;
        setPath(copy, spec.field, spec.value === '' ? null : spec.value);
        current = copy;
      }
      continue;
    }
    const text = typeof current === 'string' ? current : (JSON.stringify(current) ?? '');
    if (hex) {
      // Hex text has to stay valid hex, or it could not be sent at all.
      const digits = text.replace(/\s+/g, '');
      const half = Math.floor(digits.length / 4) * 2;
      current =
        spec.corruptMode === 'truncate'
          ? digits.slice(0, half)
          : digits.replace(/../g, (byte, i: number) =>
              i % 6 === 0 ? (Number.parseInt(byte, 16) ^ 0xff).toString(16).padStart(2, '0').toUpperCase() : byte,
            );
      continue;
    }
    current =
      spec.corruptMode === 'truncate'
        ? text.slice(0, Math.floor(text.length / 2))
        : text.replace(/[0-9A-Za-z]/g, (ch, i: number) => (i % 3 === 0 ? '#' : ch));
  }
  return current;
}
