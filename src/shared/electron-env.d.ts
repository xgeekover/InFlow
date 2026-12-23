/** Only the engine process has this; Electron adds it to Node's `process`. */
declare namespace NodeJS {
  interface Process {
    parentPort: {
      postMessage(message: unknown): void;
      on(event: 'message', listener: (e: { data: unknown; ports: MessagePortLike[] }) => void): void;
    };
  }
}
interface MessagePortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  start(): void;
}
