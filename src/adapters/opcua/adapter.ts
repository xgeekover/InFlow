import { appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import dns from 'node:dns';
import { join } from 'node:path';
import {
  AttributeIds,
  ClientMonitoredItemGroup,
  type ClientSession,
  type ClientSubscription,
  type DataType,
  DataType as DataTypes,
  type DataValue,
  extractFullyQualifiedDomainName,
  MessageSecurityMode,
  nodesets,
  OPCUACertificateManager,
  OPCUAClient,
  OPCUAServer,
  resolveNodeId,
  SecurityPolicy,
  StatusCodes,
  TimestampsToReturn,
  type UAVariable,
  UserTokenType,
  type Variant,
} from 'node-opcua';
import type {
  Config,
  Endpoint,
  EndpointContext,
  Operation,
  OperationResult,
  ProtocolAdapter,
} from '../../core/port.ts';
import { listOf } from '../fields.ts';
import { opcuaManifest } from './manifest.ts';
import { fromVariant, toVariant } from './values.ts';

/**
 * The library asks the network for the full name of this PC before its first connection. Where
 * nobody answers, as on a Mac that is offline, that takes half a minute. It keeps the name that it
 * finds the first time, and takes the plain host name when it cannot ask.
 */
function useHostName() {
  const { lookup } = dns;
  dns.lookup = ((...args: unknown[]) => (args.at(-1) as (e: Error) => void)(new Error('Not asked'))) as typeof lookup;
  // The question is put before this returns, so nothing else ever meets the replacement.
  void extractFullyQualifiedDomainName();
  dns.lookup = lookup;
}
useHostName();
const at = (what: string) => appendFileSync(join(tmpdir(), 'diag.log'), `${new Date().toISOString()} ${process.pid} ${`DIAG ${Math.round(performance.now())} ${what}`}\n`);
at('adapter loaded');

async function certificates(dataDir: string, role: 'client' | 'server', acceptUnknown: boolean) {
  at(`certificates ${role}`);
  const manager = new OPCUACertificateManager({
    rootFolder: join(dataDir, 'opcua', role),
    automaticallyAcceptUnknownCertificate: acceptUnknown,
  });
  await manager.initialize();
  at(`certificates ${role} done`);
  return manager;
}

function describe(value: DataValue) {
  return {
    value: fromVariant(value.value),
    dataType: value.value ? DataTypes[value.value.dataType] : 'Null',
    status: value.statusCode.name,
    sourceTimestamp: value.sourceTimestamp?.toISOString() ?? null,
  };
}

class OpcUaClient implements Endpoint {
  private readonly config: Config;
  private readonly ctx: EndpointContext;
  private readonly types = new Map<string, DataType>();
  private client: OPCUAClient | null = null;
  private session: ClientSession | null = null;

  constructor(config: Config, ctx: EndpointContext) {
    this.config = config;
    this.ctx = ctx;
  }
  async open() {
    const { config } = this;
    const mode = String(config.securityMode ?? 'None') as keyof typeof MessageSecurityMode;
    const policy = String(config.securityPolicy ?? 'None') as keyof typeof SecurityPolicy;
    if ((mode === 'None') !== (policy === 'None'))
      throw new Error('Security mode and policy must both be None, or both be set');
    const client = OPCUAClient.create({
      applicationName: 'InFlow',
      endpointMustExist: false,
      securityMode: MessageSecurityMode[mode],
      securityPolicy: SecurityPolicy[policy],
      clientCertificateManager: await certificates(this.ctx.dataDir, 'client', config.trustUnknown === true),
      // The runtime reconnects, so that every protocol reports a lost connection the same way.
      connectionStrategy: { maxRetry: 0, initialDelay: 100, maxDelay: 500 },
      transportTimeout: 60_000,
      keepSessionAlive: true,
    });
    client.on('backoff', () => {});
    const timer = setTimeout(() => void client.disconnect().catch(() => {}), Number(config.connectTimeoutMs ?? 5000));
    try {
      at('client connect');
      await client.connect(String(config.url));
      at('client connected');
      this.session = await client.createSession(
        config.user
          ? { type: UserTokenType.UserName, userName: String(config.user), password: String(config.password ?? '') }
          : { type: UserTokenType.Anonymous },
      );
      at('client session');
      this.client = client;
      await this.monitor();
      at('client monitors');
    } catch (e) {
      this.client = null;
      this.session = null;
      await client.disconnect().catch(() => {});
      throw e;
    } finally {
      clearTimeout(timer);
    }
    const lost = () => {
      if (this.client === client) this.ctx.lost('The OPC UA connection was lost');
    };
    client.on('connection_lost', lost);
    client.on('close', lost);
    this.session.on('session_closed', lost);
  }

  private async monitor() {
    const nodes = listOf(this.config.monitor);
    if (nodes.length === 0) return;
    const samplingInterval = Number(this.config.samplingMs ?? 100);
    const subscription = await this.session!.createSubscription2({
      requestedPublishingInterval: samplingInterval,
      requestedLifetimeCount: 1000,
      requestedMaxKeepAliveCount: 10,
      maxNotificationsPerPublish: 1000,
      publishingEnabled: true,
      priority: 1,
    });
    const group = ClientMonitoredItemGroup.create(
      subscription as ClientSubscription,
      nodes.map((nodeId) => ({ nodeId, attributeId: AttributeIds.Value })),
      // A queue keeps short-lived states that come and go between two publishing cycles.
      { samplingInterval, discardOldest: true, queueSize: 100 },
      TimestampsToReturn.Both,
    );
    const started = new Set<number>();
    await new Promise<void>((resolve, reject) => {
      group.on('initialized', () => resolve());
      group.on('err', (message) => reject(new Error(message)));
      group.on('changed', (_item, value, index) => {
        // The first notification is the value at the time of subscribing, not a change.
        if (!started.has(index)) {
          started.add(index);
          return;
        }
        this.ctx
          .receive({
            operation: 'change',
            address: nodes[index]!,
            headers: {},
            payload: describe(value),
            status: value.statusCode.name,
          })
          .catch(() => {});
      });
    });
    // Changes made before the first value arrives would be taken for the starting value.
    const deadline = Date.now() + 5000;
    while (started.size < nodes.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    if (started.size < nodes.length)
      throw new Error('Some monitored nodes did not report a value. Check the node list.');
  }

  async close() {
    const { client, session } = this;
    this.client = null;
    this.session = null;
    await session?.close(true).catch(() => {});
    await client?.disconnect().catch(() => {});
  }

  async execute(op: Operation): Promise<OperationResult> {
    const session = this.session!;
    if (!op.address) throw new Error('NodeId is empty');
    if (op.operation === 'read') {
      const value = await session.read({ nodeId: op.address, attributeId: AttributeIds.Value });
      return {
        status: value.statusCode.name,
        headers: {},
        payload: describe(value),
        failed: !value.statusCode.isGood(),
      };
    }
    if (op.operation === 'write') {
      const type = op.params.dataType
        ? DataTypes[String(op.params.dataType) as keyof typeof DataTypes]
        : await this.typeOf(op.address);
      const payload =
        op.payload !== null && typeof op.payload === 'object' && 'value' in op.payload ? op.payload.value : op.payload;
      const status = await session.write({
        nodeId: op.address,
        attributeId: AttributeIds.Value,
        value: { value: toVariant(type, payload) },
      });
      return { status: status.name, headers: {}, failed: !status.isGood() };
    }
    const objectId = String(op.params.objectId);
    const { inputArguments } = await session.getArgumentDefinition(resolveNodeId(op.address));
    const values = Array.isArray(op.payload) ? op.payload : op.payload === undefined ? [] : [op.payload];
    const result = await session.call({
      objectId,
      methodId: op.address,
      inputArguments: inputArguments.map((a, i) => toVariant(a.dataType.value as DataType, values[i])),
    });
    return {
      status: result.statusCode.name,
      headers: {},
      payload: (result.outputArguments ?? []).map((v) => fromVariant(v)),
      failed: !result.statusCode.isGood(),
    };
  }
  private async typeOf(nodeId: string): Promise<DataType> {
    let type = this.types.get(nodeId);
    if (type === undefined) {
      type = await this.session!.getBuiltInDataType(resolveNodeId(nodeId));
      this.types.set(nodeId, type);
    }
    return type;
  }
}

class OpcUaSimulator implements Endpoint {
  private readonly config: Config;
  private readonly ctx: EndpointContext;
  private readonly variables = new Map<string, { node: UAVariable; type: DataType; assign(v: Variant): void }>();
  private server: OPCUAServer | null = null;

  constructor(config: Config, ctx: EndpointContext) {
    this.config = config;
    this.ctx = ctx;
  }
  async open() {
    const { config } = this;
    const definitions = String(config.nodes ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [nodeId = '', typeName = 'String', initial = ''] = line.split('|').map((s) => s.trim());
        const type = DataTypes[typeName as keyof typeof DataTypes];
        if (!/^ns=1;[sigb]=.+/.test(nodeId)) throw new Error(`NodeId must start with ns=1; — ${line}`);
        if (type === undefined) throw new Error(`Unknown data type "${typeName}" — ${line}`);
        const numeric = type !== DataTypes.String && type !== DataTypes.Boolean && type !== DataTypes.DateTime;
        const start =
          initial !== ''
            ? initial
            : numeric
              ? '0'
              : type === DataTypes.Boolean
                ? 'false'
                : type === DataTypes.DateTime
                  ? new Date(0).toISOString()
                  : '';
        return { nodeId, type, value: toVariant(type, start) };
      });
    const server = new OPCUAServer({
      hostname: String(config.host),
      // `hostname` is only the advertised name; without `host` the server listens on every interface.
      host: String(config.host),
      port: Number(config.port),
      resourcePath: String(config.path || '/UA/InFlow'),
      nodeset_filename: [nodesets.standard],
      // A simulator exists to be connected to, so it accepts any client certificate.
      serverCertificateManager: await certificates(this.ctx.dataDir, 'server', true),
      securityPolicies: [
        SecurityPolicy.None,
        SecurityPolicy.Basic256Sha256,
        SecurityPolicy.Aes128_Sha256_RsaOaep,
        SecurityPolicy.Aes256_Sha256_RsaPss,
      ],
      securityModes: [MessageSecurityMode.None, MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt],
      allowAnonymous: true,
      buildInfo: { productName: 'InFlow Simulator' },
    });
    this.server = server;
    at('server created');
    await server.initialize();
    at('server initialized');
    const space = server.engine.addressSpace!;
    const namespace = space.getOwnNamespace();
    const device = namespace.addObject({ organizedBy: space.rootFolder.objects, browseName: 'Simulator' });
    for (const { nodeId, type, value } of definitions) {
      let current = value;
      const node = namespace.addVariable({
        componentOf: device,
        nodeId: nodeId.replace(/^ns=1;/, ''),
        browseName: nodeId.replace(/^ns=1;[sigb]=/, ''),
        dataType: DataTypes[type],
        minimumSamplingInterval: 0,
        value: {
          get: () => current,
          // Called for every write by a client, even when the value does not change.
          set: (written: Variant) => {
            current = written;
            this.ctx
              .receive({
                operation: 'write',
                address: nodeId,
                headers: {},
                payload: { value: fromVariant(written), dataType: DataTypes[written.dataType] },
              })
              .catch(() => {});
            return StatusCodes.Good;
          },
        },
      });
      this.variables.set(nodeId, {
        node,
        type,
        assign: (v) => {
          current = v;
        },
      });
    }
    at('variables');
    await server.start();
    at('server started');
  }
  async close() {
    const server = this.server;
    this.server = null;
    this.variables.clear();
    await server?.shutdown(0);
  }
  async execute(op: Operation): Promise<OperationResult> {
    const found = this.variables.get(op.address);
    if (!found) throw new Error(`The simulator has no node ${op.address}`);
    const payload =
      op.payload !== null && typeof op.payload === 'object' && 'value' in op.payload ? op.payload.value : op.payload;
    const variant = toVariant(found.type, payload);
    found.assign(variant);
    // Pushes the value to subscribers at once instead of at the next sampling.
    found.node.setValueFromSource(variant);
    return { status: 'Good', headers: {} };
  }
}

export const opcuaAdapter: ProtocolAdapter = {
  manifest: opcuaManifest,
  createClient: (config, ctx) => new OpcUaClient(config, ctx),
  createSimulator: (config, ctx) => new OpcUaSimulator(config, ctx),
};
