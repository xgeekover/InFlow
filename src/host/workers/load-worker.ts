import { loadFor } from '../../adapters/registry.ts';
import { createCodec } from '../../core/codec.ts';
import { attachCorrelation } from '../../core/correlation.ts';
import { Histogram } from '../../core/histogram.ts';
import { type Config, carriesHeaders, type Endpoint, type Inbound, type Operation } from '../../core/port.ts';
import { reasonOf } from '../../core/reason.ts';
import { Tally } from '../../core/tally.ts';
import { renderPayload, renderRecord, renderText, renderValue, toText } from '../../core/template.ts';
import { within } from '../../engine/abort.ts';
import type { EndpointSpec } from '../../engine/endpoint-runtime.ts';
import { FarEnd, type LoadCounters, Profile } from '../../load/generator.ts';
import type { LoadTest } from '../../shared/model.ts';
import { serveJob } from './job-worker.ts';

export type LoadPart =
  | { role: 'send'; test: LoadTest; env: Record<string, string>; endpoint: EndpointSpec | null; worker: number }
  | { role: 'listen'; test: LoadTest; endpoint: EndpointSpec };

const TICK_MS = 2;
const REPORT_MS = 1000;
const now = () => performance.timeOrigin + performance.now();

serveJob<LoadPart>((part, port) => (part.role === 'send' ? sender(part, port) : listener(part, port)));

type Port = { report(name: string, data: unknown): void; ask<R>(m: string, p: unknown, s?: AbortSignal): Promise<R> };

/** Sends at a set rate, whether or not the other side keeps up. That is what shows where it stops keeping up. */
function sender(part: Extract<LoadPart, { role: 'send' }>, port: Port) {
  const { test, env, endpoint: spec, worker } = part;
  const profile = new Profile(test, 1 / test.workers);
  const latency = new Histogram();
  const counters: LoadCounters = { sent: 0, ok: 0, failed: 0, behindMs: 0, inFlight: 0, peakInFlight: 0 };
  const errors = new Map<string, number>();
  const fresh = new Tally();
  const limit = Math.max(1, Math.floor(test.maxInFlight / test.workers));
  const abort = new AbortController();
  let connections: Endpoint[] = [];
  let codec: ReturnType<typeof createCodec> | null = null;
  let headersAllowed = false;
  let turn = 0;
  let next = 0;
  let begun = 0;
  let timer: NodeJS.Timeout | null = null;
  let reporting: NodeJS.Timeout | null = null;

  const failed = (e: unknown, n: number) => {
    counters.failed += n;
    // Cut only where passwords are hidden first, except for what is too long in any case.
    const text = reasonOf(e).slice(0, 2000);
    if (errors.has(text) || errors.size < 20) errors.set(text, (errors.get(text) ?? 0) + n);
    // A lost connection counts as no message, but it is one error.
    fresh.add(text, '', Math.max(1, n));
  };
  const report = () => {
    port.report('stats', { ...counters, latency: latency.drain(), errors: [...errors], worker });
    const failures = fresh.take();
    if (failures.length > 0) port.report('errors', failures);
    counters.behindMs = 0;
    counters.peakInFlight = counters.inFlight;
  };

  const connect = async (i: number) => {
    const adapter = await loadFor(spec!);
    let current: Endpoint;
    const ctx = {
      receive: async () => undefined,
      lost: (reason: string) => {
        if (connections[i] !== current || abort.signal.aborted) return;
        failed(new Error(reason), 0);
        // Comes back by itself: a load test shows how the other side copes, also with lost connections.
        const again = () => {
          if (!abort.signal.aborted) connect(i).catch(() => setTimeout(again, 500));
        };
        setTimeout(again, 100);
      },
      dataDir: spec!.dataDir,
    };
    current = adapter.createClient(spec!.config, ctx);
    try {
      await current.open();
    } catch (e) {
      await current.close().catch(() => {});
      throw e;
    }
    connections[i] = current;
    codec ??= adapter.manifest.payload === 'bytes' ? createCodec(spec!.channel.codec, spec!.schemas) : null;
    headersAllowed = carriesHeaders(adapter.manifest, spec!.config);
  };

  const operation = (seq: number, sentAt: number): Operation => {
    const { channel } = spec!;
    const scope = { env, seq, sentAt, worker };
    const headers = renderRecord(test.headers, scope);
    let payload = renderPayload(test.payload, scope, !codec || channel.codec.format !== 'text');
    payload = attachCorrelation(channel, headersAllowed, `load-${seq}`, headers, payload);
    const params: Config = {};
    for (const [k, v] of Object.entries(test.params))
      params[k] = typeof v === 'string' ? toText(renderValue(v, scope)) : (v as Config[string]);
    return {
      operation: test.operation,
      address: renderText(test.address, scope),
      params,
      headers,
      payload: codec ? codec.encode(payload) : payload,
    };
  };

  /** `due` is when it should have gone out: waiting for a free place counts as latency, too. */
  const fire = async (seqs: number[], due: number) => {
    counters.sent += seqs.length;
    counters.inFlight += seqs.length;
    if (counters.inFlight > counters.peakInFlight) counters.peakInFlight = counters.inFlight;
    try {
      if (test.target === 'workflow') {
        const input = renderRecord(test.input, { env, seq: seqs[0], sentAt: due });
        const r = await port.ask<{ status: string; error: string }>(
          'runWorkflow',
          { workflowId: test.workflowId, input },
          abort.signal,
        );
        if (r.status !== 'passed') throw new Error(r.error || r.status);
        counters.ok += seqs.length;
      } else {
        const connection = connections[turn++ % connections.length];
        if (!connection) throw new Error('Not connected');
        const ops = seqs.map((s) => operation(s, due));
        const results = await within(abort.signal, 30_000, (limit) =>
          connection.executeBatch && ops.length > 1
            ? connection.executeBatch(ops, limit)
            : Promise.all(ops.map((op) => connection.execute(op, limit).catch((e: Error) => e))),
        );
        for (const r of results)
          if (r instanceof Error) failed(r, 1);
          else if (r.failed) failed(new Error(`Status ${r.status}`), 1);
          else counters.ok++;
      }
      latency.record(now() - due, seqs.length);
    } catch (e) {
      if (!abort.signal.aborted) failed(e, seqs.length);
    } finally {
      counters.inFlight -= seqs.length;
    }
  };

  const tick = () => {
    const at = now() - begun;
    const due = profile.due(at);
    while (next < due && counters.inFlight < limit) {
      const n = Math.min(test.batchSize, due - next, limit - counters.inFlight);
      // Numbers are unique over all Workers.
      const seqs = Array.from({ length: n }, (_, i) => (next + i) * test.workers + worker);
      next += n;
      void fire(seqs, begun + timeOf(next - n, at));
    }
    if (next < due) counters.behindMs = Math.max(counters.behindMs, at - timeOf(next, at));
    if (at >= profile.durationMs && next >= profile.total) {
      void finish();
      return;
    }
    timer = setTimeout(tick, TICK_MS);
  };
  /** When request number `n` was due, found by halving. Good enough at a millisecond. */
  const timeOf = (n: number, before: number) => {
    let [lo, hi] = [lastDue, before];
    while (hi - lo > 1) {
      const mid = (lo + hi) / 2;
      if (profile.due(mid) > n) hi = mid;
      else lo = mid;
    }
    lastDue = Math.max(0, lo - 1);
    return hi;
  };
  let lastDue = 0;

  const finish = async () => {
    for (let i = 0; i < 1200 && counters.inFlight > 0; i++) await new Promise((r) => setTimeout(r, 25));
    end();
    port.report('sent', { worker });
  };
  const end = () => {
    if (timer) clearTimeout(timer);
    if (reporting) clearInterval(reporting);
    timer = null;
    reporting = null;
    report();
  };
  return {
    start: async () => {
      if (test.target === 'channel') {
        const share = Math.max(1, Math.ceil(test.connections / test.workers));
        connections = new Array(share);
        for (let i = 0; i < share; i++) await connect(i);
      }
    },
    /** All Workers begin at the same moment, when every connection is there. */
    go: () => {
      begun = now();
      reporting = setInterval(report, REPORT_MS);
      tick();
    },
    stop: async () => {
      abort.abort(new Error('The test was stopped'));
      if (reporting) end();
      await Promise.all(connections.map((c) => c?.close().catch(() => {})));
      return null;
    },
    expect: () => null,
  };
}

/** Counts what arrives at the far end. */
function listener({ test, endpoint: spec }: Extract<LoadPart, { role: 'listen' }>, port: Port) {
  const far = new FarEnd(test.measure!);
  let codec: ReturnType<typeof createCodec> | null = null;
  let endpoint: Endpoint | null = null;
  const receive = async (m: Inbound) => {
    let payload: unknown = null;
    try {
      payload = codec ? codec.decode(m.payload as Uint8Array) : m.payload;
    } catch {
      // Counted as a message that is not ours.
    }
    far.accept(payload, now());
    return undefined;
  };
  const timer = setInterval(() => port.report('arrived', far.take()), REPORT_MS);
  return {
    start: async () => {
      const adapter = await loadFor(spec);
      codec = adapter.manifest.payload === 'bytes' ? createCodec(spec.channel.codec, spec.schemas) : null;
      const key = adapter.manifest.source?.addressKey;
      const config = key && test.measure!.address ? { ...spec.config, [key]: test.measure!.address } : spec.config;
      endpoint = adapter.createClient(config, { receive, lost: () => {}, dataDir: spec.dataDir });
      await endpoint.open();
    },
    go: () => null,
    expect: (total: number) => far.expect(total),
    stop: async () => {
      clearInterval(timer);
      await endpoint?.close().catch(() => {});
      return null;
    },
  };
}
