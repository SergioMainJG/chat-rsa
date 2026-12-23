import { createServer, type Socket } from 'node:net';

export type HangingServer = {
  /** Connections accepted so far, still open or not. */
  readonly accepted: () => number;
  readonly close: () => Promise<void>;
  readonly url: string;
};

/**
 * A local TCP server that accepts connections and never answers: every Valkey command sent to it
 * hangs, like a Valkey that is up at the network level but stuck.
 */
export async function startHangingServer(): Promise<HangingServer> {
  const sockets = new Set<Socket>();
  let accepted = 0;
  const server = createServer((socket) => {
    accepted += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    accepted: () => accepted,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
    url: `redis://127.0.0.1:${String(port)}`,
  };
}
