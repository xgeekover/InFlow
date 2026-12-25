import http from 'node:http';
import { Agent, request } from 'undici';
import type {
  Config,
  Endpoint,
  EndpointContext,
  Operation,
  OperationResult,
  ProtocolAdapter,
} from '../../core/port.ts';
import { tlsOptions } from '../fields.ts';
import { restManifest } from './manifest.ts';

const MAX_BODY = 64 * 1024 * 1024;
const PROBE_MS = 5000;
/** What a proxy says when the server behind it is not there. */
const NOBODY_BEHIND = [502, 503, 504];

function flatten(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).flatMap(([k, v]) => (v === undefined ? [] : [[k, Array.isArray(v) ? v.join(', ') : v]])),
  );
}

/** An endless answer must not fill the memory. */
async function bodyOf(stream: AsyncIterable<Buffer> & { destroy(): unknown }): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_BODY) {
      stream.destroy();
      throw new Error(`The answer is larger than ${MAX_BODY / 1024 / 1024} MB`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

class RestClient implements Endpoint {
  private readonly config: Config;
  private agent: Agent | null = null;

  constructor(config: Config) {
    this.config = config;
  }
  async open() {
    const url = new URL(String(this.config.baseUrl));
    if (!/^https?:$/.test(url.protocol)) throw new Error('Base URL must start with http:// or https://');
    this.agent = new Agent({
      connections: Number(this.config.connections ?? 64),
      connect: tlsOptions(this.config),
      // Time limits belong to the step, which passes an abort signal.
      headersTimeout: 0,
      bodyTimeout: 0,
    });
  }
  /** HEAD changes nothing, and any answer to it, also 401 or 404, shows that the server is there. */
  async probe() {
    const signal = AbortSignal.timeout(PROBE_MS);
    const { statusCode, body } = await request(String(this.config.baseUrl), {
      method: 'HEAD',
      headers: this.authorization(),
      dispatcher: this.agent!,
      signal,
    }).catch((e) => {
      throw signal.aborted ? new Error(`Timed out: no answer within ${PROBE_MS / 1000} s`) : e;
    });
    await body.dump();
    if (NOBODY_BEHIND.includes(statusCode)) throw new Error(`The server answered HTTP ${statusCode}`);
  }
  async close() {
    const agent = this.agent;
    this.agent = null;
    await agent?.destroy();
  }
  async execute(op: Operation, signal: AbortSignal): Promise<OperationResult> {
    const base = String(this.config.baseUrl).replace(/\/+$/, '');
    const target = op.address === '' ? base : `${base}${op.address.startsWith('/') ? '' : '/'}${op.address}`;
    const headers: Record<string, string> = { ...this.authorization(), ...op.headers };
    const body = op.payload as Buffer;
    const method = String(op.params.method ?? 'GET').toUpperCase();
    const hasType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
    if (body.length > 0 && !hasType) headers['content-type'] = 'application/json';
    const response = await request(target, {
      method: method as 'GET',
      headers,
      ...(body.length > 0 ? { body } : {}),
      dispatcher: this.agent!,
      signal,
    });
    const bytes = await bodyOf(response.body);
    return {
      status: String(response.statusCode),
      headers: flatten(response.headers),
      payload: bytes,
      failed: response.statusCode >= 400,
    };
  }
  private authorization(): Record<string, string> {
    const { auth, username, secret } = this.config;
    if (auth === 'basic')
      return { authorization: `Basic ${Buffer.from(`${username ?? ''}:${secret ?? ''}`).toString('base64')}` };
    if (auth === 'bearer') return { authorization: `Bearer ${secret ?? ''}` };
    if (auth === 'header' && username) return { [String(username)]: String(secret ?? '') };
    return {};
  }
}

class RestSimulator implements Endpoint {
  private readonly config: Config;
  private readonly ctx: EndpointContext;
  private server: http.Server | null = null;

  constructor(config: Config, ctx: EndpointContext) {
    this.config = config;
    this.ctx = ctx;
  }
  async open() {
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: (e as Error).message }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: String(this.config.host), port: Number(this.config.port) }, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (e) => this.ctx.lost(e.message));
    this.server = server;
  }
  async close() {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
  async execute(): Promise<OperationResult> {
    throw new Error('A REST server answers requests; it cannot start one');
  }
  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    const base = String(this.config.basePath ?? '').replace(/\/+$/, '');
    const url = req.url ?? '/';
    const path = base && url.startsWith(base) ? url.slice(base.length) || '/' : url;
    const reply = await this.ctx.receive({
      operation: 'request',
      address: `${req.method} ${path}`,
      headers: flatten(req.headers),
      payload: Buffer.concat(chunks),
    });
    if (reply === undefined) {
      // The message was lost on purpose, so the caller sees a broken connection.
      req.socket.destroy();
      return;
    }
    if (reply.status === '') {
      res.writeHead(501, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'No simulator rule matches', request: `${req.method} ${path}` }));
      return;
    }
    const status = Number(reply.status);
    const body = (reply.payload as Buffer | undefined) ?? Buffer.alloc(0);
    res.writeHead(status >= 200 && status <= 599 ? status : 500, {
      'content-type': 'application/json',
      ...reply.headers,
      'content-length': body.length,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }
}

export const restAdapter: ProtocolAdapter = {
  manifest: restManifest,
  createClient: (config) => new RestClient(config),
  createSimulator: (config, ctx) => new RestSimulator(config, ctx),
};
