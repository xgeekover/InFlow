import type { MessageCodec } from '../core/codec.ts';
import { getPath } from '../core/path.ts';
import type { Endpoint, Inbound, LogSource, OperationResult, ProtocolAdapter } from '../core/port.ts';
import { renderText } from '../core/template.ts';
import type { EndpointSpec } from '../engine/endpoint-runtime.ts';
import { maskHeadersOut } from '../engine/masking.ts';
import type { NodeData } from '../shared/model.ts';
import type { InboxRow, StreamStore } from './store.ts';

export interface SourceRecord {
  partition: string;
  position: string;
  ts: number;
  key: string;
  address: string;
  headers: Record<string, string>;
  /** The source may hand it out a second time after a new connection. */
  repeats?: boolean;
  /** Tells it from others with the same position. */
  name?: string;
  /** Decoded when `decode` is called, so that a message nobody can read is dealt with like any other error. */
  decode(): unknown;
}
/** Where events come from. Nothing is read ahead without a limit, and nothing is given up before `commit`. */
export interface Source {
  open(): Promise<void>;
  read(max: number, waitMs: number): Promise<SourceRecord[]>;
  commit(positions: Record<string, string>): Promise<void>;
  lag(): Promise<Record<string, number>>;
  close(): Promise<void>;
}
export interface SourceDeps {
  nodeId: string;
  data: NodeData<'source'>;
  spec: EndpointSpec;
  adapter: ProtocolAdapter;
  codec: MessageCodec | null;
  store: StreamStore;
  worker: number;
  settings: { pipelineId: string; inboxSize: number; retentionMs: number; buffer: number };
  env: Record<string, string>;
  sinceTs: number | null;
  /** How far this stream had read before the connection was lost. What it read is still on its way. */
  resume(partition: string): string | null;
  /** The connection is gone and has to be made again. */
  lost(reason: string): void;
  dropped(count: number): void;
}

export function createSource(deps: SourceDeps): Source {
  const kind = deps.adapter.manifest.source?.kind;
  if (kind === 'log') return new LogReader(deps);
  if (kind === 'push') return new InboxReader(deps);
  if (kind === 'poll') return new PollReader(deps);
  throw new Error(`${deps.adapter.manifest.label} cannot be read as a stream`);
}

const list = (text: unknown): string[] =>
  String(text ?? '')
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

/** The other side keeps the events and remembers how far we are. */
class LogReader implements Source {
  private readonly deps: SourceDeps;
  private readonly log: LogSource;

  constructor(deps: SourceDeps) {
    const { adapter, spec, data, settings, nodeId } = deps;
    this.deps = deps;
    const key = adapter.manifest.source!.addressKey;
    const name = deps.store.brokerName();
    this.log = adapter.createLog!(
      spec.config,
      {
        topics: list(data.address || (key ? spec.config[key] : '')),
        groupId: data.groupId.trim() || `${name}-${settings.pipelineId}-${nodeId}`,
        from: data.from,
        sinceTs: deps.sinceTs,
        buffer: settings.buffer,
        instanceId: `${deps.store.installation()}-${nodeId}-${deps.worker}`,
      },
      { lost: (reason) => deps.lost(reason) },
    );
  }
  open() {
    return this.log.open();
  }
  async read(max: number, waitMs: number) {
    const { codec } = this.deps;
    return (await this.log.read(max, waitMs)).map((r) => ({
      partition: r.partition,
      position: r.position,
      ts: r.ts,
      key: r.key,
      address: r.address,
      headers: r.headers,
      repeats: true,
      decode: () => (codec ? codec.decode(r.payload as Uint8Array) : r.payload),
    }));
  }
  commit(positions: Record<string, string>) {
    return this.log.commit(positions);
  }
  lag() {
    return this.log.lag();
  }
  close() {
    return this.log.close();
  }
}

interface Arrival {
  row: Omit<InboxRow, 'id'>;
  bytes: number;
  kept(): void;
  failed(e: unknown): void;
}
const FORGET_MS = 10_000;
/** Senders that are kept waiting for room and do not stop by themselves, and what they may hold in memory. */
const MAX_PARKED = 1000;
const MAX_PARKED_BYTES = 64 * 1024 * 1024;
/** The sender must not believe that the event arrived. Adapters pass that on in their own way. */
class NotKept extends Error {}

/**
 * Events that arrive once. They are written to disk before the sender hears that they arrived, and
 * read back from there, so a crash loses none and they can be processed again.
 */
class InboxReader implements Source {
  private readonly deps: SourceDeps;
  private readonly partition: string;
  private endpoint: Endpoint | null = null;
  private arrivals: Arrival[] = [];
  private flushing = false;
  private cursor = 0;
  private processed = 0;
  private waiting = 0;
  private forgotten = 0;
  private readonly readers: (() => void)[] = [];
  /** Waiting for room, in the order in which they came. */
  private readonly room: Arrival[] = [];
  private parkedBytes = 0;
  private ending = false;
  private closed = false;

  constructor(deps: SourceDeps) {
    this.deps = deps;
    this.partition = `inbox ${deps.nodeId}`;
  }

  async open() {
    const { deps } = this;
    const { store, adapter, spec, data } = deps;
    const saved = Number(store.position(this.partition) ?? 0);
    this.processed = deps.sinceTs === null ? saved : Math.min(saved, store.before(deps.sinceTs));
    this.cursor = Number(deps.resume(this.partition) ?? this.processed);
    this.waiting = store.waiting(this.cursor);
    const key = adapter.manifest.source!.addressKey;
    const config = key && data.address ? { ...spec.config, [key]: data.address } : spec.config;
    // Asked for before the installation, which tells an old stream from a new one.
    const name = store.brokerName();
    const ctx = {
      receive: (m: Inbound) => this.receive(m),
      lost: (reason: string) => deps.lost(reason),
      dataDir: spec.dataDir,
      paced: true,
      session: `${name}-${store.installation().slice(0, 13)}-${deps.nodeId}`,
    };
    if (data.listen && !adapter.createSimulator) throw new Error(`${adapter.manifest.label} cannot listen`);
    this.endpoint = data.listen ? adapter.createSimulator!(config, ctx) : adapter.createClient(config, ctx);
    await this.endpoint.open();
  }

  /** Answers when the event is on disk. That answer is what a sender with an own queue waits for. */
  private async receive(m: Inbound): Promise<OperationResult | undefined> {
    const { deps } = this;
    if (this.closed) throw new NotKept('The stream is not receiving');
    // At the end everything that is here already is kept, also beyond the limit.
    if (this.ending) return this.keep(m, 0, false);
    const bytes = m.payload instanceof Uint8Array ? m.payload.byteLength : 0;
    // Nobody overtakes those that wait already.
    const full = this.room.length > 0 || this.waiting + this.arrivals.length >= deps.settings.inboxSize;
    const { overflow } = deps.data;
    const crowded = this.room.length >= MAX_PARKED || this.parkedBytes + bytes > MAX_PARKED_BYTES;
    if (
      full &&
      (overflow === 'dropNewest' || (overflow === 'block' && crowded && !deps.adapter.manifest.source!.paces))
    ) {
      deps.dropped(1);
      return { status: '503', headers: {} };
    }
    return this.keep(m, bytes, full && overflow === 'block');
  }
  private async keep(m: Inbound, bytes: number, park: boolean): Promise<OperationResult> {
    const payload = m.payload instanceof Uint8Array ? m.payload : (JSON.stringify(m.payload) ?? null);
    await new Promise<void>((kept, failed) => {
      const arrival: Arrival = {
        row: {
          ts: Date.now(),
          operation: m.operation,
          address: m.address,
          headers: JSON.stringify(maskHeadersOut(m.headers)),
          payload,
        },
        bytes,
        kept,
        failed: (e) => failed(new NotKept(`The event could not be kept: ${(e as Error).message}`)),
      };
      if (park) {
        this.parkedBytes += bytes;
        this.room.push(arrival);
        return;
      }
      this.arrivals.push(arrival);
      this.flush();
    });
    return { status: '202', headers: {} };
  }
  /** Whatever arrived within one turn is written in one transaction. */
  private flush() {
    if (this.flushing) return;
    this.flushing = true;
    setImmediate(() => {
      this.flushing = false;
      this.write();
    });
  }
  private write() {
    const batch = this.arrivals;
    this.arrivals = [];
    if (batch.length === 0) return;
    try {
      this.deps.store.receive(batch.map((a) => a.row));
    } catch (e) {
      // A new connection is where a sender with an own queue begins again with what was not kept.
      this.deps.dropped(batch.length);
      this.deps.lost(`Events cannot be kept: ${(e as Error).message}`);
      for (const a of batch) a.failed(e);
      return;
    }
    this.waiting += batch.length;
    for (const a of batch) a.kept();
    for (const r of this.readers.splice(0)) r();
    if (this.deps.data.overflow === 'dropOldest') this.dropOldest();
  }
  private dropOldest() {
    const over = this.waiting - this.deps.settings.inboxSize;
    if (over <= 0) return;
    const rows = this.deps.store.next(this.cursor, over);
    if (rows.length === 0) return;
    this.cursor = rows.at(-1)!.id;
    this.waiting -= rows.length;
    this.deps.dropped(rows.length);
  }

  async read(max: number, waitMs: number): Promise<SourceRecord[]> {
    let rows = this.deps.store.next(this.cursor, max);
    if (rows.length === 0) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          const i = this.readers.indexOf(wake);
          if (i >= 0) this.readers.splice(i, 1);
          resolve();
        };
        const timer = setTimeout(wake, waitMs);
        this.readers.push(wake);
      });
      rows = this.deps.store.next(this.cursor, max);
    }
    if (rows.length === 0) return [];
    this.cursor = rows.at(-1)!.id;
    this.waiting -= rows.length;
    this.admit();
    const { codec } = this.deps;
    return rows.map((r) => ({
      partition: this.partition,
      position: String(r.id),
      ts: r.ts,
      key: '',
      address: r.address,
      headers: JSON.parse(r.headers) as Record<string, string>,
      decode: () => {
        if (r.payload === null) return null;
        if (typeof r.payload === 'string') return JSON.parse(r.payload);
        return codec ? codec.decode(r.payload) : Buffer.from(r.payload).toString('utf8');
      },
    }));
  }
  private admit() {
    const free = this.deps.settings.inboxSize - this.waiting - this.arrivals.length;
    const next = free > 0 ? this.room.splice(0, free) : [];
    if (next.length === 0) return;
    for (const a of next) this.parkedBytes -= a.bytes;
    this.arrivals.push(...next);
    this.flush();
  }

  async commit(positions: Record<string, string>) {
    const position = positions[this.partition];
    if (position === undefined) return;
    this.deps.store.savePositions({ [this.partition]: position });
    this.processed = Number(position);
    if (Date.now() - this.forgotten < FORGET_MS) return;
    this.forgotten = Date.now();
    this.deps.store.forget(this.processed, Date.now() - this.deps.settings.retentionMs);
  }
  async lag() {
    return { inbox: this.waiting + this.arrivals.length + this.room.length };
  }
  async close() {
    this.ending = true;
    const endpoint = this.endpoint;
    this.endpoint = null;
    this.arrivals.push(...this.room.splice(0));
    this.write();
    for (const r of this.readers.splice(0)) r();
    // A moment for the confirmations of what was just written.
    await new Promise((r) => setImmediate(r));
    // The connection hands over what it has read already before it is gone.
    await endpoint?.close();
    this.closed = true;
    this.write();
  }
}

/** Asks again and again for rows after the last one it knows. */
class PollReader implements Source {
  private readonly deps: SourceDeps;
  private readonly partition: string;
  private readonly endpoint: Endpoint;
  private cursor: unknown;
  private next = 0;

  constructor(deps: SourceDeps) {
    this.deps = deps;
    this.partition = `rows ${deps.nodeId}`;
    this.endpoint = deps.adapter.createClient(deps.spec.config, {
      receive: async () => undefined,
      lost: (reason) => deps.lost(reason),
      dataDir: deps.spec.dataDir,
    });
  }
  async open() {
    const saved = this.deps.sinceTs === null ? this.deps.store.position(this.partition) : null;
    const at = this.deps.resume(this.partition) ?? saved;
    this.cursor = at === null ? first(renderText(this.deps.data.cursorStart, { env: this.deps.env })) : JSON.parse(at);
    await this.endpoint.open();
  }
  async read(max: number, waitMs: number): Promise<SourceRecord[]> {
    const wait = this.next - Date.now();
    if (wait > 0) {
      await new Promise((r) => setTimeout(r, Math.min(wait, waitMs)));
      if (wait > waitMs) return [];
    }
    const { data, adapter } = this.deps;
    const result = await this.endpoint.execute(
      {
        operation: adapter.manifest.operations[0]!.name,
        address: data.query,
        params: { maxRows: max },
        headers: {},
        payload: adapter.manifest.source!.named ? { cursor: this.cursor } : [this.cursor],
      },
      AbortSignal.timeout(60_000),
    );
    const { rows } = result.payload as { rows: Record<string, unknown>[] };
    // More is probably waiting when the answer was full.
    this.next = rows.length >= max ? 0 : Date.now() + data.pollMs;
    const cursors = rows.map((row) => {
      const at = cursorOf(row, data.cursorField);
      if (at === undefined || at === null) throw new Error(`The query returns no column ${data.cursorField}`);
      return at;
    });
    // Rows with the same cursor are done together: the next query would skip those that are left.
    let safe = JSON.stringify(this.cursor);
    let nth = 0;
    return rows.map((row, i) => {
      const at = cursors[i];
      const own = JSON.stringify(at);
      nth = i > 0 && own === JSON.stringify(cursors[i - 1]) ? nth + 1 : 0;
      if (own !== JSON.stringify(cursors[i + 1])) safe = own;
      this.cursor = at;
      return {
        partition: this.partition,
        position: safe,
        // The same each time it is read, so that whoever has seen it knows it again.
        name: nth === 0 ? own : `${own}#${nth}`,
        ts: Date.now(),
        key: String(at),
        address: '',
        headers: {},
        decode: () => row,
      };
    });
  }
  async commit(positions: Record<string, string>) {
    if (positions[this.partition] !== undefined) this.deps.store.savePositions(positions);
  }
  async lag() {
    return {};
  }
  close() {
    return this.endpoint.close();
  }
}
const first = (text: string): unknown => (/^-?\d+(\.\d+)?$/.test(text) ? Number(text) : text);
/** Databases differ in how they write the names of columns. */
function cursorOf(row: Record<string, unknown>, field: string): unknown {
  const exact = getPath(row, field);
  if (exact !== undefined) return exact;
  const name = Object.keys(row).find((k) => k.toLowerCase() === field.toLowerCase());
  return name === undefined ? undefined : row[name];
}
