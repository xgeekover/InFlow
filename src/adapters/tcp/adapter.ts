import net from 'node:net';
import tls from 'node:tls';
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
import { FrameReader, type Framing, frame } from './framing.ts';
import { tcpManifest } from './manifest.ts';

const SENT: OperationResult = { status: 'sent', headers: {} };

function write(socket: net.Socket, config: Config, body: Buffer): Promise<void> {
  const bytes = frame(config.framing as Framing, body, Number(config.frameLength ?? 0));
  return new Promise((resolve, reject) => {
    if (socket.destroyed) reject(new Error('Connection is closed'));
    else socket.write(bytes, (e) => (e ? reject(e) : resolve()));
  });
}

class TcpClient implements Endpoint {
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
  private socket: net.Socket | null = null;

  constructor(config: Config, ctx: EndpointContext) {
    this.config = config;
    this.ctx = ctx;
    this.inflow = ctx.paced ? new Inflow() : null;
  }
  async open() {
    const { config } = this;
    const target = { host: String(config.host), port: Number(config.port) };
    const reader = new FrameReader(config.framing as Framing, Number(config.frameLength ?? 0));
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s: net.Socket = config.tls ? tls.connect({ ...target, ...tlsOptions(config) }) : net.connect(target);
      const timer = setTimeout(
        () => s.destroy(new Error('Connect timed out')),
        Number(config.connectTimeoutMs ?? 5000),
      );
      s.once(config.tls ? 'secureConnect' : 'connect', () => {
        clearTimeout(timer);
        s.off('error', reject);
        resolve(s);
      });
      s.once('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    socket.setNoDelay(true);
    const receive = (body: Buffer) =>
      this.ctx.receive({ operation: 'message', address: this.peer(), headers: {}, payload: body });
    const inbox = this.inflow?.join(socket);
    socket.on('data', (chunk: Buffer) => {
      try {
        for (const body of reader.push(chunk))
          if (inbox) inbox.push(body.byteLength, () => receive(body));
          else if (!this.exchange.offer(body)) void receive(body);
      } catch (e) {
        socket.destroy(e as Error);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      inbox?.leave();
      this.exchange.fail('Connection was closed before a reply arrived');
      if (this.socket === socket) this.ctx.lost('Connection was closed by the other side');
    });
    this.socket = socket;
  }
  private peer() {
    return `${this.config.host}:${this.config.port}`;
  }
  async close() {
    const socket = this.socket;
    this.socket = null;
    socket?.destroy();
    await this.inflow?.drained();
  }
  async execute(op: Operation, signal: AbortSignal): Promise<OperationResult> {
    const send = () => write(this.socket!, this.config, op.payload as Buffer);
    if (op.operation === 'send') {
      await send();
      return SENT;
    }
    return { status: 'ok', headers: {}, payload: await this.exchange.request(send, signal) };
  }
}

class TcpSimulator implements Endpoint {
  private readonly config: Config;
  private readonly ctx: EndpointContext;
  private readonly inflow: Inflow | null;
  private readonly sockets = new Map<number, net.Socket>();
  private server: net.Server | null = null;
  private nextId = 1;

  constructor(config: Config, ctx: EndpointContext) {
    this.config = config;
    this.ctx = ctx;
    this.inflow = ctx.paced ? new Inflow() : null;
  }
  async open() {
    // Fails here, not on the first connection, when the framing is not usable.
    new FrameReader(this.config.framing as Framing, Number(this.config.frameLength ?? 0));
    const server = net.createServer((socket) => {
      const id = this.nextId++;
      const reader = new FrameReader(this.config.framing as Framing, Number(this.config.frameLength ?? 0));
      this.sockets.set(id, socket);
      socket.setNoDelay(true);
      const receive = (body: Buffer) =>
        this.ctx.receive({
          operation: 'message',
          address: `${socket.remoteAddress}`,
          headers: {},
          payload: body,
          replyTo: id,
        });
      const inbox = this.inflow?.join(socket);
      socket.on('data', (chunk: Buffer) => {
        try {
          for (const body of reader.push(chunk))
            if (inbox) inbox.push(body.byteLength, () => receive(body));
            else void receive(body);
        } catch {
          socket.destroy();
        }
      });
      socket.on('error', () => {});
      socket.on('close', () => {
        inbox?.leave();
        this.sockets.delete(id);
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
    for (const s of this.sockets.values()) s.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await this.inflow?.drained();
  }
  async execute(op: Operation): Promise<OperationResult> {
    const targets = op.replyTo === undefined ? [...this.sockets.values()] : [this.sockets.get(op.replyTo as number)];
    if (targets.length === 0 || targets.includes(undefined)) throw new Error('No client is connected');
    await Promise.all(targets.map((s) => write(s!, this.config, op.payload as Buffer)));
    return SENT;
  }
}

export const tcpAdapter: ProtocolAdapter = {
  manifest: tcpManifest,
  createClient: (config, ctx) => new TcpClient(config, ctx),
  createSimulator: (config, ctx) => new TcpSimulator(config, ctx),
};
