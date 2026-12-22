import type {
  AdapterManifest,
  Config,
  Endpoint,
  EndpointContext,
  Operation,
  OperationResult,
  ProtocolAdapter,
} from '../../src/core/port.ts';

/** Protocols that exist only in tests. The engine has never heard of them. */
const base: Omit<AdapterManifest, 'protocol' | 'label' | 'simulator' | 'sharedMedium' | 'reply'> = {
  headers: true,
  payload: 'bytes',
  systemOperation: 'push',
  clientFields: [],
  simulatorFields: [],
  operations: [
    { name: 'call', label: { ko: '', en: '' }, actors: ['peer'], params: [], hasPayload: true },
    { name: 'push', label: { ko: '', en: '' }, actors: ['peer', 'system'], params: [], hasPayload: true },
  ],
};

/** Request and reply, like REST. */
export function pigeonPost(): ProtocolAdapter {
  const lofts = new Map<string, EndpointContext>();
  const clients = new Set<EndpointContext>();
  const server = (config: Config, ctx: EndpointContext): Endpoint => ({
    open: async () => void lofts.set(String(config.loft ?? 'main'), ctx),
    close: async () => void lofts.delete(String(config.loft ?? 'main')),
    execute: async (op) => {
      for (const c of clients)
        void c.receive({ operation: 'message', address: op.address, headers: op.headers, payload: op.payload });
      return { status: 'sent', headers: {} };
    },
  });
  const client = (config: Config, ctx: EndpointContext): Endpoint => ({
    open: async () => void clients.add(ctx),
    close: async () => void clients.delete(ctx),
    execute: async (op: Operation): Promise<OperationResult> => {
      const loft = lofts.get(String(config.loft ?? 'main'));
      if (!loft) throw new Error('connection refused');
      const reply = await loft.receive({
        operation: op.operation,
        address: op.address,
        headers: op.headers,
        payload: op.payload,
      });
      if (!reply) throw new Error('connection reset');
      return reply.status === ''
        ? { status: '501', headers: {}, failed: true }
        : { ...reply, failed: Number(reply.status) >= 400 };
    },
  });
  return {
    manifest: {
      ...base,
      protocol: 'pigeon',
      label: 'Pigeon',
      simulator: 'server',
      sharedMedium: false,
      reply: 'return',
    },
    createClient: client,
    createSimulator: server,
  };
}

/** Publish and subscribe, like a broker. */
export function drumNetwork(): ProtocolAdapter {
  const members = new Set<EndpointContext>();
  const member = (_: Config, ctx: EndpointContext): Endpoint => ({
    open: async () => void members.add(ctx),
    close: async () => void members.delete(ctx),
    execute: async (op) => {
      for (const m of members)
        if (m !== ctx)
          void m.receive({ operation: 'message', address: op.address, headers: op.headers, payload: op.payload });
      return { status: 'sent', headers: {} };
    },
  });
  return {
    manifest: { ...base, protocol: 'drum', label: 'Drum', simulator: 'client', sharedMedium: true, reply: 'send' },
    createClient: member,
    createSimulator: member,
  };
}
