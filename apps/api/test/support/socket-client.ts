import { SOCKET_IO_PATH } from '@chat-rsa/contracts/messaging-socket';
import { randomBytes } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';

export function b64(bytes: number): string {
  return randomBytes(bytes).toString('base64');
}

/** A Socket.IO test client: one connection of its own, no reconnection. */
export function connectSocket(
  baseUrl: string,
  token: null | string,
  extraHeaders: Record<string, string> = {},
): Socket {
  return io(baseUrl, {
    ...(token === null ? {} : { auth: { token } }),
    extraHeaders,
    forceNew: true,
    path: SOCKET_IO_PATH,
    reconnection: false,
    transports: ['websocket'],
  });
}

/** Resolves with the first `event` payload, or rejects after `timeoutMs`. */
export async function nextEvent<T>(socket: Socket, event: string, timeoutMs = 3000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      reject(new Error(`No "${event}" within ${String(timeoutMs)} ms`));
    }, timeoutMs);
    function onEvent(payload: T): void {
      clearTimeout(timer);
      resolve(payload);
    }
    socket.once(event, onEvent);
  });
}

/** Resolves with the first `error` frame whose code is `code`. */
export async function nextError(
  socket: Socket,
  code: string,
  timeoutMs = 3000,
): Promise<{ code: string; message: string; ref: null | string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('error', onError);
      reject(new Error(`No "${code}" error within ${String(timeoutMs)} ms`));
    }, timeoutMs);
    function onError(payload: { code: string; message: string; ref: null | string }): void {
      if (payload.code === code) {
        clearTimeout(timer);
        socket.off('error', onError);
        resolve(payload);
      }
    }
    socket.on('error', onError);
  });
}

/** Counts every `event` the socket receives from now on. */
export function countEvents(socket: Socket, event: string): () => number {
  let count = 0;
  socket.on(event, () => {
    count += 1;
  });
  return () => count;
}

/** Waits `ms` milliseconds (only to show that something did NOT happen in that window). */
export async function quietFor(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** A `message.send` payload with valid field sizes. */
export function sendPayload(
  roomId: string,
  idempotencyKey: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    authTag: b64(16),
    chainIndex: 0,
    ciphertext: b64(32),
    idempotencyKey,
    iv: b64(12),
    keyEpoch: 1,
    roomId,
    signature: b64(64),
    ...overrides,
  };
}
