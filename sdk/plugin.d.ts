/**
 * Types for InLoop plugins. Use them from plain JavaScript:
 *
 *   /** @type {import('../../plugin').Plugin} *\/
 *   export default { createClient(config, ctx) { ... } };
 *
 * `tests/unit/sdk.test.ts` keeps this file in step with the app.
 */

export type Config = Record<string, string | number | boolean | null>;

export interface Operation {
  operation: string;
  address: string;
  params: Config;
  headers: Record<string, string>;
  /** Bytes with `payload: "bytes"`, any value with `"native"`. */
  payload: unknown;
  /** What `receive` was given as `replyTo`, for example which connection to answer on. */
  replyTo?: unknown;
}

export interface OperationResult {
  status: string;
  headers: Record<string, string>;
  /** Leave it out when the protocol has no answer to give. */
  payload?: unknown;
  /** The other side answered, but with a failure. */
  failed?: boolean;
}

export interface Inbound {
  operation: string;
  address: string;
  headers: Record<string, string>;
  payload: unknown;
  status?: string;
  replyTo?: unknown;
}

export interface Context {
  /**
   * Hands over what has arrived. In a stream it resolves when the event is safe on disk, and rejects
   * when it could not be kept: only then may the sender be told that it arrived.
   */
  receive(message: Inbound): Promise<OperationResult | undefined>;
  /** Call it when the connection is gone without `close()`. The app connects again. */
  lost(reason: string): void;
  /** A folder the plugin may keep files in. */
  dataDir: string;
  /** Set in streams: stop reading while many calls of `receive` have not resolved. */
  paced?: boolean;
  /** Set in streams: a name that stays the same, for servers that keep messages for a client that is away. */
  session?: string;
}

export interface Endpoint {
  /** Resolves when it is ready for use. */
  open(): Promise<void>;
  /**
   * Only for a protocol whose `open` does not talk to the other side: throws when nobody answers.
   * Called after `open` when the user tests the connection. Must not change anything over there.
   */
  probe?(): Promise<void>;
  /** Ends everything that was opened, also when `open` has failed half way. */
  close(): Promise<void>;
  /** Throws when it did not work. `signal` ends it early. */
  execute(op: Operation, signal: AbortSignal): Promise<OperationResult>;
  /** One result for each, in order. Throw only when the connection is the problem. */
  executeBatch?(ops: Operation[], signal: AbortSignal): Promise<(OperationResult | Error)[]>;
}

export interface LogRecord extends Inbound {
  key: string;
  partition: string;
  /** Digits only, and always rising within a partition. */
  position: string;
  /** Epoch milliseconds. */
  ts: number;
}

export interface LogOptions {
  topics: string[];
  groupId: string;
  from: 'latest' | 'earliest';
  /** Begin at the first event at or after this moment, whatever was saved. */
  sinceTs: number | null;
  /** Records that may be kept in memory before they are read. */
  buffer: number;
  instanceId: string;
}

/** For a source of the kind `log`, which can be read again from any position. */
export interface LogSource {
  open(): Promise<void>;
  read(max: number, waitMs: number): Promise<LogRecord[]>;
  commit(positions: Record<string, string>): Promise<void>;
  lag(): Promise<Record<string, number>>;
  close(): Promise<void>;
}

export interface Plugin {
  createClient(config: Config, ctx: Context): Endpoint;
  /** Needed unless `adapter.simulator` is `none`. */
  createSimulator?(config: Config, ctx: Context): Endpoint;
  /** Needed when `adapter.source.kind` is `log`. */
  createLog?(config: Config, options: LogOptions, ctx: Pick<Context, 'lost'>): LogSource;
}
