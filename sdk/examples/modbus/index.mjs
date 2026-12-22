// Modbus TCP for FlowCraft, in one file without any dependency.
// See ../../README.md for what each function has to do.
import { connect, createServer } from 'node:net';

const READ = 3;
const WRITE_ONE = 6;
const WRITE_MANY = 16;
const ERRORS = { 1: 'illegal function', 2: 'illegal data address', 3: 'illegal data value', 4: 'server failure' };

const u16 = (...values) => {
  const b = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => {
    b.writeUInt16BE(v & 0xffff, i * 2);
  });
  return b;
};
/** Transaction, protocol 0, length, unit, then the function and its data. */
const frame = (transaction, unit, pdu) =>
  Buffer.concat([u16(transaction, 0, pdu.length + 1), Buffer.from([unit]), pdu]);

/** Calls `each` with every complete frame, however the network cut them up. */
function frames(each) {
  let rest = Buffer.alloc(0);
  return (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    while (rest.length >= 8) {
      const end = 6 + rest.readUInt16BE(4);
      if (rest.length < end) return;
      each({ transaction: rest.readUInt16BE(0), unit: rest[6], pdu: rest.subarray(7, end) });
      rest = rest.subarray(end);
    }
  };
}
const registers = (payload) => {
  const values = Array.isArray(payload) ? payload : [payload?.value ?? payload];
  if (values.length === 0 || values.some((v) => !Number.isInteger(Number(v)) || v === null))
    throw new Error('The payload must be a whole number or a list of them');
  return values.map(Number);
};

export default {
  /** Our own side: a client of the PLC. */
  createClient(config, ctx) {
    let socket = null;
    let next = 0;
    let closing = false;
    const waiting = new Map();
    const fail = (reason) => {
      for (const w of waiting.values()) w.reject(new Error(reason));
      waiting.clear();
    };
    const ask = (pdu, signal) =>
      new Promise((resolve, reject) => {
        if (!socket) return reject(new Error('not connected'));
        next = (next + 1) & 0xffff;
        const id = next;
        const give = () => {
          waiting.delete(id);
          reject(signal.reason);
        };
        signal.addEventListener('abort', give, { once: true });
        const done = (f) => (v) => {
          signal.removeEventListener('abort', give);
          f(v);
        };
        waiting.set(id, { resolve: done(resolve), reject: done(reject) });
        socket.write(frame(id, Number(config.unitId ?? 1), pdu));
      });
    return {
      open: () =>
        new Promise((resolve, reject) => {
          const s = connect({ host: String(config.host), port: Number(config.port) });
          s.setTimeout(Number(config.connectTimeoutMs ?? 5000), () => s.destroy(new Error('Connect timed out')));
          s.once('connect', () => {
            s.setTimeout(0);
            s.setNoDelay(true);
            socket = s;
            resolve();
          });
          s.on('error', reject);
          s.on(
            'data',
            frames(({ transaction, pdu }) => {
              const w = waiting.get(transaction);
              waiting.delete(transaction);
              w?.resolve(pdu);
            }),
          );
          s.on('close', () => {
            const was = socket === s;
            if (was) socket = null;
            fail('The connection was closed');
            // The app connects again by itself when it is told.
            if (was && !closing) ctx.lost('The connection was closed');
          });
        }),
      close: async () => {
        closing = true;
        socket?.destroy();
        socket = null;
        fail('The connection is closed');
      },
      execute: async (op, signal) => {
        const start = Number(op.address);
        if (!Number.isInteger(start) || start < 0) throw new Error(`Not a register: ${op.address}`);
        let pdu;
        if (op.operation === 'read')
          pdu = Buffer.concat([Buffer.from([READ]), u16(start, Number(op.params.count ?? 1))]);
        else {
          const values = registers(op.payload);
          pdu =
            values.length === 1
              ? Buffer.concat([Buffer.from([WRITE_ONE]), u16(start, values[0])])
              : Buffer.concat([
                  Buffer.from([WRITE_MANY]),
                  u16(start, values.length),
                  Buffer.from([values.length * 2]),
                  u16(...values),
                ]);
        }
        const answer = await ask(pdu, signal);
        if (answer[0] & 0x80)
          return {
            status: `error ${answer[1]}`,
            headers: {},
            payload: { error: ERRORS[answer[1]] ?? 'unknown' },
            failed: true,
          };
        if (op.operation !== 'read') return { status: 'ok', headers: {}, payload: null };
        const values = [];
        for (let i = 2; i < 2 + answer[1]; i += 2) values.push(answer.readUInt16BE(i));
        return { status: 'ok', headers: {}, payload: { values } };
      },
    };
  },

  /** The simulated PLC. What is written to it goes through `ctx.receive`, so rules and faults apply. */
  createSimulator(config, ctx) {
    const memory = new Uint16Array(Number(config.size ?? 1000));
    const sockets = new Set();
    const exception = (code, reason) => Buffer.from([code | 0x80, reason]);
    const serve = async (pdu) => {
      const code = pdu[0];
      const start = pdu.readUInt16BE(1);
      if (code === READ) {
        const count = pdu.readUInt16BE(3);
        if (start + count > memory.length) return exception(code, 2);
        const r = await ctx.receive({ operation: 'read', address: String(start), headers: {}, payload: { count } });
        // `undefined`: a fault of the test lost the message, so there is no answer.
        if (r === undefined) return null;
        return Buffer.concat([Buffer.from([READ, count * 2]), u16(...memory.subarray(start, start + count))]);
      }
      if (code !== WRITE_ONE && code !== WRITE_MANY) return exception(code, 1);
      const values = [];
      if (code === WRITE_ONE) values.push(pdu.readUInt16BE(3));
      else for (let i = 6; i < pdu.length; i += 2) values.push(pdu.readUInt16BE(i));
      if (start + values.length > memory.length) return exception(code, 2);
      const r = await ctx.receive({ operation: 'write', address: String(start), headers: {}, payload: { values } });
      if (r === undefined) return null;
      if (r.failed) return exception(code, 4);
      memory.set(values, start);
      return pdu.subarray(0, 5);
    };
    const server = createServer((s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
      s.on('error', () => {});
      s.on(
        'data',
        frames(({ transaction, unit, pdu }) => {
          serve(pdu).then(
            (answer) => answer && !s.destroyed && s.write(frame(transaction, unit, answer)),
            () => !s.destroyed && s.write(frame(transaction, unit, exception(pdu[0], 4))),
          );
        }),
      );
    });
    return {
      open: () =>
        new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(Number(config.port), String(config.host), resolve);
        }),
      close: () =>
        new Promise((resolve) => {
          for (const s of sockets) s.destroy();
          server.close(() => resolve());
        }),
      execute: async (op) => {
        const start = Number(op.address);
        const values = registers(op.payload);
        if (!Number.isInteger(start) || start < 0 || start + values.length > memory.length)
          throw new Error(`Not a register: ${op.address}`);
        memory.set(values, start);
        return { status: 'ok', headers: {}, payload: null };
      },
    };
  },
};
