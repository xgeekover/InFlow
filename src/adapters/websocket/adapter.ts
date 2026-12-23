import { type RawData, WebSocket, WebSocketServer } from 'ws';
import type {
  Config,
  Endpoint,
  EndpointContext,
  Operation,
  OperationResult,
  ProtocolAdapter,
} from '../../core/port.ts';
import { Exchange } from '../exchange.ts';
import { tlsOptions } from '../fields.ts';
import { Inflow } from '../inbox.ts';
import { websocketManifest } from './manifest.ts';

const SENT: OperationResult = { status: 'sent', headers: {} };
const MAX_PAYLOAD = 64 * 1024 * 1024;

function bytesOf(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return data instanceof ArrayBuffer ? Buffer.from(data) : data;
}

function send(socket: WebSocket, body: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) reject(new Error('Connection is closed'));
    // Text frames, because that is what MES and robot gateways exchange.
    else socket.send(body, { binary: false }, (e) => (e ? reject(e) : resolve()));
  });
}

class WebSocketClient implements Endpoint {
  private readonly config: Config;
  private readonly ctx: EndpointContext;
  private readonly inflow: Inflow | null;
  private readonly exchange = new Exchange<Buffer>(async () => {
    await this.close();
    await this.open().catch((e) => {
      this.ctx.lost((e as Error).message);
      throw e;
    });
  });
  private socket: WebSocket | null = null;

  constructor(config: Config, ctx: EndpointContext) {
    this.config = config;
    this.ctx = ctx;
    this.inflow = ctx.paced ? new Inflow() : null;
  }
  async open() {
    const { config } = this;
    const socket = new WebSocket(String(config.url), config.subprotocol ? [String(config.subprotocol)] : [], {
      handshakeTimeout: Number(config.connectTimeoutMs ?? 5000),
      maxPayload: MAX_PAYLOAD,
      ...(config.token ? { headers: { authorization: `Bearer ${config.token}` } } : {}),
      ...tlsOptions(config),
    });
    const receive = (body: Buffer) =>
      this.ctx.receive({ operation: 'message', address: String(config.url), headers: {}, payload: body });
    const inbox = this.inflow?.join(socket);
    socket.on('message', (data) => {
      const body = bytesOf(data);
      if (inbox) inbox.push(body.byteLength, () => receive(body));
      else if (!this.exchange.offer(body)) void receive(body);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      inbox?.leave();
      this.exchange.fail('Connection was closed before a reply arrived');
      if (this.socket === socket) this.ctx.lost('Connection was closed by the other side');
    });
    this.socket = socket;
  }
  async close() {
    const socket = this.socket;
    this.socket = null;
    socket?.terminate();
    await this.inflow?.drained();
  }
  async execute(op: Operation, signal: AbortSignal): Promise<OperationResult> {
    const body = op.payload as Buffer;
    if (op.operation === 'send') {
      await send(this.socket!, body);
      return SENT;
    }
    return { status: 'ok', headers: {}, payload: await this.exchange.request(() => send(this.socket!, body), signal) };
  }
}

class WebSocketSimulator implements Endpoint {
  private readonly config: Config;
  private readonly ctx: EndpointContext;
  private readonly inflow: Inflow | null;
  private readonly sockets = new Map<number, WebSocket>();
  private server: WebSocketServer | null = null;
  private nextId = 1;

  constructor(config: Config, ctx: EndpointContext) {
    this.config = config;
    this.ctx = ctx;
    this.inflow = ctx.paced ? new Inflow() : null;
  }
  async open() {
    const path = String(this.config.path || '/');
    const server = new WebSocketServer({
      host: String(this.config.host),
      port: Number(this.config.port),
      maxPayload: MAX_PAYLOAD,
      ...(path === '/' ? {} : { path }),
    });
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    server.on('error', (e) => this.ctx.lost(e.message));
    server.on('connection', (socket) => {
      const id = this.nextId++;
      this.sockets.set(id, socket);
      const receive = (body: Buffer) =>
        this.ctx.receive({ operation: 'message', address: path, headers: {}, payload: body, replyTo: id });
      const inbox = this.inflow?.join(socket);
      socket.on('message', (data) => {
        const body = bytesOf(data);
        if (inbox) inbox.push(body.byteLength, () => receive(body));
        else void receive(body);
      });
      socket.on('error', () => {});
      socket.on('close', () => {
        inbox?.leave();
        this.sockets.delete(id);
      });
    });
    this.server = server;
  }
  async close() {
    const server = this.server;
    this.server = null;
    for (const s of this.sockets.values()) s.terminate();
    this.sockets.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await this.inflow?.drained();
  }
  async execute(op: Operation): Promise<OperationResult> {
    const targets = op.replyTo === undefined ? [...this.sockets.values()] : [this.sockets.get(op.replyTo as number)];
    if (targets.length === 0 || targets.includes(undefined)) throw new Error('No client is connected');
    await Promise.all(targets.map((s) => send(s!, op.payload as Buffer)));
    return SENT;
  }
}

export const websocketAdapter: ProtocolAdapter = {
  manifest: websocketManifest,
  createClient: (config, ctx) => new WebSocketClient(config, ctx),
  createSimulator: (config, ctx) => new WebSocketSimulator(config, ctx),
};
