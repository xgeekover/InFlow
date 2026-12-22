import type { BatchResult, Config, Endpoint, Operation, OperationResult } from '../../core/port.ts';
import { plain } from '../plain.ts';

export interface QueryResult {
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
}

/** What differs between databases. Everything else about a DB channel is shared. */
export interface Driver {
  open(): Promise<void>;
  close(): Promise<void>;
  run(
    sql: string,
    binds: unknown[] | Record<string, unknown>,
    options: { maxRows: number; signal: AbortSignal },
  ): Promise<QueryResult>;
  /** The same statement for many values, all of them or none. */
  batch(sql: string, binds: Binds[], signal: AbortSignal): Promise<void>;
}
export type Binds = unknown[] | Record<string, unknown>;

export class DbEndpoint implements Endpoint {
  private readonly driver: Driver;

  constructor(driver: Driver) {
    this.driver = driver;
  }
  open() {
    return this.driver.open();
  }
  close() {
    return this.driver.close();
  }
  async execute(op: Operation, signal: AbortSignal): Promise<OperationResult> {
    const binds = bindsOf(op);
    const maxRows = op.operation === 'query' ? Number(op.params.maxRows ?? 1000) : 0;
    const result = await this.driver.run(op.address, binds, { maxRows, signal });
    return { status: 'ok', headers: {}, payload: plain(result) };
  }
  /**
   * One transaction per statement text. Events of a stream nearly always share a single one. Each
   * has its own result, because those that were committed must not be sent again with the others.
   */
  async executeBatch(ops: Operation[], signal: AbortSignal): Promise<BatchResult> {
    const groups = new Map<string, { at: number[]; binds: Binds[] }>();
    const results: BatchResult = ops.map(() => ({ status: 'ok', headers: {} }));
    ops.forEach((op, i) => {
      if (op.operation !== 'execute') throw new Error('Only `execute` can be sent in batches');
      try {
        const binds = bindsOf(op);
        const group = groups.get(op.address) ?? { at: [], binds: [] };
        group.at.push(i);
        group.binds.push(binds);
        groups.set(op.address, group);
      } catch (e) {
        results[i] = e as Error;
      }
    });
    for (const [sql, { at, binds }] of groups)
      try {
        await this.driver.batch(sql, binds, signal);
      } catch (e) {
        for (const i of at) results[i] = e as Error;
      }
    return results;
  }
}

function bindsOf(op: Operation): Binds {
  if (!op.address.trim()) throw new Error('SQL is empty');
  const binds = op.payload ?? [];
  if (typeof binds !== 'object') throw new Error('Bind values must be a JSON array or object');
  return binds as Binds;
}

export function positional(binds: unknown[] | Record<string, unknown>): unknown[] {
  if (Array.isArray(binds)) return binds;
  if (Object.keys(binds).length === 0) return [];
  throw new Error('This database binds by position, so the payload must be a JSON array');
}

/** A small pool for drivers that do not bring one. */
export class Pool<C> {
  private readonly idle: C[] = [];
  private readonly queue: { resolve: (c: C) => void; reject: (e: Error) => void }[] = [];
  private size = 0;
  private closed = false;
  private readonly max: number;
  private readonly create: () => Promise<C>;
  private readonly destroy: (c: C) => void;

  constructor(max: number, create: () => Promise<C>, destroy: (c: C) => void) {
    this.max = max;
    this.create = create;
    this.destroy = destroy;
  }
  async use<T>(work: (c: C) => Promise<T>, healthy: (c: C) => boolean): Promise<T> {
    const c = await this.acquire();
    try {
      return await work(c);
    } finally {
      if (this.closed || !healthy(c)) {
        this.size--;
        this.destroy(c);
        this.serveNext();
      } else {
        const next = this.queue.shift();
        if (next) next.resolve(c);
        else this.idle.push(c);
      }
    }
  }
  private async acquire(): Promise<C> {
    if (this.closed) throw new Error('Connection is closed');
    const c = this.idle.pop();
    if (c) return c;
    if (this.size >= this.max) return new Promise((resolve, reject) => this.queue.push({ resolve, reject }));
    this.size++;
    try {
      return await this.create();
    } catch (e) {
      this.size--;
      this.serveNext();
      throw e;
    }
  }
  /** A connection went away, so a waiting caller gets a new one instead of waiting forever. */
  private serveNext() {
    const next = this.queue.shift();
    if (next) this.acquire().then(next.resolve, next.reject);
  }
  close() {
    this.closed = true;
    for (const c of this.idle.splice(0)) this.destroy(c);
    for (const q of this.queue.splice(0)) q.reject(new Error('Connection is closed'));
  }
}

/** Drivers that lose their connection do not always answer the call that was waiting. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

/** A date and time of the database without a time zone, as text that loses nothing and can be sent back. */
export const wallTime = (text: string) => text.replace(' ', 'T');

export const numberOf = (config: Config, key: string, fallback: number) => Number(config[key] ?? fallback);
