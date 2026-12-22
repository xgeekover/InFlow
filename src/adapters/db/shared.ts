import type { Config, Endpoint, Operation, OperationResult } from '../../core/port.ts';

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
}

/** Values that survive a trip between Workers and into JSON without losing precision. */
export function plain(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex').toUpperCase();
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value;
}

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
    if (!op.address.trim()) throw new Error('SQL is empty');
    const binds = op.payload ?? [];
    if (typeof binds !== 'object') throw new Error('Bind values must be a JSON array or object');
    const maxRows = op.operation === 'query' ? Number(op.params.maxRows ?? 1000) : 0;
    const result = await this.driver.run(op.address, binds as unknown[] | Record<string, unknown>, { maxRows, signal });
    return { status: 'ok', headers: {}, payload: plain(result) };
  }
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

export const numberOf = (config: Config, key: string, fallback: number) => Number(config[key] ?? fallback);
