/** Request, reply, event and cancel over any message port. Used Main ↔ Host and Host ↔ Worker. */
export interface PortLike {
  postMessage(message: unknown): void;
}
type Wire =
  | { id: number; method: string; params: unknown }
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; error: WireError }
  | { cancel: number }
  | { event: string; data: unknown };
export interface WireError {
  code: string;
  message: string;
  issues?: unknown;
}
export type Handler = (params: never, signal: AbortSignal) => unknown;

export class AppError extends Error {
  readonly code: string;
  readonly issues?: unknown;
  constructor(code: string, message: string, issues?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.issues = issues;
  }
}

export function toWireError(e: unknown): WireError {
  if (e instanceof AppError)
    return { code: e.code, message: e.message, ...(e.issues === undefined ? {} : { issues: e.issues }) };
  const error = e as Partial<Error> | undefined;
  return { code: error?.name === 'TimeoutError' ? 'timeout' : 'failed', message: error?.message || String(e) };
}

export class Rpc {
  private readonly port: PortLike;
  private readonly handlers: Record<string, Handler>;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly running = new Map<number, AbortController>();
  private readonly listeners = new Map<string, Set<(data: never) => void>>();
  private nextId = 1;
  private closed: Error | null = null;

  constructor(port: PortLike, handlers: Record<string, Handler> = {}) {
    this.port = port;
    this.handlers = handlers;
  }

  /** Feed every incoming message here. */
  receive(message: unknown): void {
    const m = message as Wire;
    if ('method' in m) void this.serve(m.id, m.method, m.params);
    else if ('cancel' in m) this.running.get(m.cancel)?.abort(new AppError('cancelled', 'Cancelled'));
    else if ('event' in m) for (const l of this.listeners.get(m.event) ?? []) l(m.data as never);
    else {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.ok) p?.resolve(m.data);
      else p?.reject(new AppError(m.error.code, m.error.message, m.error.issues));
    }
  }

  private async serve(id: number, method: string, params: unknown) {
    const controller = new AbortController();
    this.running.set(id, controller);
    try {
      if (!Object.hasOwn(this.handlers, method)) throw new AppError('unknownMethod', `Unknown method: ${method}`);
      const data = await this.handlers[method]!(params as never, controller.signal);
      this.post({ id, ok: true, data });
    } catch (e) {
      this.post({ id, ok: false, error: toWireError(e) });
    } finally {
      this.running.delete(id);
    }
  }
  private post(m: Wire) {
    try {
      this.port.postMessage(m);
    } catch (e) {
      // A value that cannot be cloned must still produce an answer, or the caller waits forever.
      if ('ok' in m && m.ok) this.port.postMessage({ id: m.id, ok: false, error: toWireError(e) });
      else throw e;
    }
  }

  call<T>(method: string, params: unknown = null, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        this.post({ cancel: id });
        reject(signal!.reason);
      };
      const settle =
        <A>(fn: (a: A) => void) =>
        (a: A) => {
          signal?.removeEventListener('abort', onAbort);
          fn(a);
        };
      this.pending.set(id, { resolve: settle(resolve as (v: unknown) => void), reject: settle(reject) });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        this.post({ id, method, params });
      } catch (e) {
        this.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        reject(e as Error);
      }
    });
  }
  emit(event: string, data: unknown) {
    if (!this.closed) this.post({ event, data });
  }
  on<T>(event: string, listener: (data: T) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as (data: never) => void);
    return () => set.delete(listener as (data: never) => void);
  }
  /** The other side is gone: nothing that was asked will be answered. */
  close(reason: Error) {
    if (this.closed) return;
    this.closed = reason;
    for (const p of this.pending.values()) p.reject(reason);
    this.pending.clear();
    for (const c of this.running.values()) c.abort(reason);
  }
}
