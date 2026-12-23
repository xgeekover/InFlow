import { serveSpawns } from './exec-spawn.ts';

/** Entry of the process in which scenarios and workflows are carried out, each in a Worker. */
process.parentPort.on('message', (e) => {
  const [port] = e.ports;
  if (!port) return;
  const receive = serveSpawns(port);
  port.on('message', (m) => receive(m.data));
  port.start();
});
