import type { MessageView, RoomReceiptView } from '@chat-rsa/contracts/messaging';

import { inject, InjectionToken, Service, signal } from '@angular/core';
import {
  type ClientToServerEvents,
  type MessageAckPayload,
  type MessageSendPayload,
  type ReceiptPayload,
  type RoomRotatedPayload,
  type SenderKeysAvailablePayload,
  type ServerToClientEvents,
  SOCKET_IO_PATH,
  type SocketErrorPayload,
  type TypingPayload,
} from '@chat-rsa/contracts/messaging-socket';
import { type } from 'arktype';
import { io, type ManagerOptions, type Socket, type SocketOptions } from 'socket.io-client';

import { SocketFrameSchemas } from './messaging-socket.schemas';

export type ChatSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export type ConnectionState = 'connected' | 'connecting' | 'disconnected' | 'unauthorized';

/** Socket payloads (`@chat-rsa/contracts/messaging-socket`) tagged with a local arrival counter. */
export type MessageAckSignal = MessageAckPayload & { readonly seq: number };

/** Receipt watermarks per member id (`RoomReceiptView` without the id). */
export type RoomReceiptMap = Readonly<Record<number, Omit<RoomReceiptView, 'userId'>>>;

export type RoomRotatedSignal = RoomRotatedPayload & { readonly seq: number };

export type SenderKeysAvailableSignal = SenderKeysAvailablePayload & { readonly seq: number };

export type SocketErrorSignal = SocketErrorPayload & { readonly seq: number };

/** Opens the Socket.IO client; tests replace it with a fake socket. */
export const SOCKET_IO_CONNECT = new InjectionToken<
  (options: Partial<ManagerOptions & SocketOptions>) => ChatSocket
>('SOCKET_IO_CONNECT', { factory: () => io });

/** Uniform source in [0, 1) for the backoff jitter; tests pin it. */
export const SOCKET_RANDOM = new InjectionToken<() => number>('SOCKET_RANDOM', {
  factory: () => Math.random,
});

/**
 * The chat's Socket.IO connection. Reconnects like the legacy client: full-jitter exponential
 * backoff (1 s base, 30 s cap) after a lost connection, at once when the browser comes back
 * `online`, and never after `auth_failed`, which moves to `unauthorized` (sign in again). Every
 * frame is checked against `SocketFrameSchemas` and dropped when it does not match (S9 F6).
 */
@Service()
export class MessagingSocketService {
  readonly connectionState = signal<ConnectionState>('disconnected');
  readonly lastError = signal<null | SocketErrorSignal>(null);
  readonly latestAck = signal<MessageAckSignal | null>(null);
  readonly latestMessage = signal<MessageView | null>(null);
  readonly onlineByRoom = signal<Readonly<Record<string, readonly number[]>>>({});
  readonly receiptsByRoom = signal<Readonly<Record<string, RoomReceiptMap | undefined>>>({});
  readonly roomRotated = signal<null | RoomRotatedSignal>(null);
  readonly senderKeysAvailable = signal<null | SenderKeysAvailableSignal>(null);
  /**
   * When the socket's session expires (ISO 8601), from `ready` and moved by `auth.refreshed`, which
   * the server pushes after a `POST /api/auth/refresh` of this session.
   */
  readonly sessionExpiresAt = signal<null | string>(null);
  readonly typingByRoom = signal<Readonly<Record<string, readonly number[]>>>({});

  /** Reconnection attempts since the last `ready`; it picks the backoff delay. */
  private attempt = 0;
  private eventSeq = 0;
  private readonly openSocket = inject(SOCKET_IO_CONNECT);
  private readonly random = inject(SOCKET_RANDOM);
  private reconnectTimer: null | ReturnType<typeof setTimeout> = null;
  private socket: ChatSocket | null = null;

  connect(): void {
    if (this.socket) {
      if (this.connectionState() !== 'unauthorized') {
        return;
      }
      // An unauthorized stop keeps the dead socket; a new session (sign-in again, pageshow) needs a
      // fresh one, so tear it down first.
      this.disconnect();
    }
    this.connectionState.set('connecting');
    const socket = this.openSocket({
      path: SOCKET_IO_PATH,
      // Reconnection is ours (legacy full-jitter backoff), not Socket.IO's.
      reconnection: false,
      transports: ['websocket', 'polling'],
      withCredentials: true,
    });
    this.socket = socket;
    this.attempt = 0;
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onOnline);
    }

    socket.on('connect_error', (error: unknown) => {
      if (handshakeErrorCode(error) === 'auth_failed') {
        this.stopUnauthorized();
        return;
      }
      this.scheduleReconnect();
    });

    socket.on('disconnect', (reason: string) => {
      if (this.connectionState() === 'unauthorized' || reason === 'io client disconnect') {
        return;
      }
      this.connectionState.set('disconnected');
      this.scheduleReconnect();
    });

    socket.on('ready', (raw: unknown) => {
      const frame = SocketFrameSchemas.ready(raw);
      if (frame instanceof type.errors) {
        return;
      }
      this.attempt = 0;
      this.sessionExpiresAt.set(frame.expiresAt);
      this.connectionState.set('connected');
    });

    socket.on('auth.refreshed', (raw: unknown) => {
      const frame = SocketFrameSchemas['auth.refreshed'](raw);
      if (frame instanceof type.errors) {
        return;
      }
      this.sessionExpiresAt.set(frame.expiresAt);
    });

    socket.on('error', (raw: unknown) => {
      const frame = SocketFrameSchemas.error(raw);
      if (frame instanceof type.errors) {
        return;
      }
      this.eventSeq += 1;
      if (frame.code === 'auth_failed') {
        this.stopUnauthorized();
      }
      this.lastError.set({
        code: frame.code,
        message: frame.message,
        ref: frame.ref,
        seq: this.eventSeq,
      });
    });

    socket.on('message.new', (raw: unknown) => {
      const frame = SocketFrameSchemas['message.new'](raw);
      if (frame instanceof type.errors) {
        return;
      }
      this.latestMessage.set(frame.message);
    });

    socket.on('message.ack', (raw: unknown) => {
      const frame = SocketFrameSchemas['message.ack'](raw);
      if (frame instanceof type.errors) {
        return;
      }
      this.eventSeq += 1;
      this.latestAck.set({
        duplicate: frame.duplicate,
        idempotencyKey: frame.idempotencyKey,
        message: frame.message,
        seq: this.eventSeq,
      });
      this.latestMessage.set(frame.message);
    });

    socket.on('receipt', (raw: unknown) => {
      const frame = SocketFrameSchemas.receipt(raw);
      if (frame instanceof type.errors) {
        return;
      }
      const { delivered, read, roomId, userId } = frame;
      this.receiptsByRoom.update((map) => ({
        ...map,
        [roomId]: {
          ...map[roomId],
          [userId]: { delivered, read },
        },
      }));
    });

    socket.on('sender-keys.available', (raw: unknown) => {
      const frame = SocketFrameSchemas['sender-keys.available'](raw);
      if (frame instanceof type.errors) {
        return;
      }
      this.eventSeq += 1;
      this.senderKeysAvailable.set({
        keyEpoch: frame.keyEpoch,
        roomId: frame.roomId,
        senderId: frame.senderId,
        seq: this.eventSeq,
      });
    });

    socket.on('room.rotated', (raw: unknown) => {
      const frame = SocketFrameSchemas['room.rotated'](raw);
      if (frame instanceof type.errors) {
        return;
      }
      this.eventSeq += 1;
      this.roomRotated.set({ keyEpoch: frame.keyEpoch, roomId: frame.roomId, seq: this.eventSeq });
    });

    socket.on('presence.snapshot', (raw: unknown) => {
      const frame = SocketFrameSchemas['presence.snapshot'](raw);
      if (frame instanceof type.errors) {
        return;
      }
      this.onlineByRoom.update((map) => ({ ...map, [frame.roomId]: frame.online }));
    });

    socket.on('presence', (raw: unknown) => {
      const frame = SocketFrameSchemas.presence(raw);
      if (frame instanceof type.errors) {
        return;
      }
      this.onlineByRoom.update((map) => ({
        ...map,
        [frame.roomId]: toggled(map[frame.roomId], frame.userId, frame.online),
      }));
    });

    socket.on('typing', (raw: unknown) => {
      const frame = SocketFrameSchemas.typing(raw);
      if (frame instanceof type.errors) {
        return;
      }
      this.typingByRoom.update((map) => ({
        ...map,
        [frame.roomId]: toggled(map[frame.roomId], frame.userId, frame.active),
      }));
    });
  }

  disconnect(): void {
    this.clearReconnect();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onOnline);
    }
    this.socket?.disconnect();
    this.socket = null;
    this.connectionState.set('disconnected');
  }

  emitReceipt(payload: ReceiptPayload): void {
    this.socket?.emit('receipt', payload);
  }

  emitTyping(payload: TypingPayload): void {
    this.socket?.emit('typing', payload);
  }

  sendMessage(payload: MessageSendPayload): void {
    this.socket?.emit('message.send', payload);
  }

  subscribeRoom(roomId: string): void {
    this.socket?.emit('room.subscribe', { roomId });
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /** A recovered network is a new start: reconnect now, with the backoff reset. */
  private readonly onOnline = (): void => {
    const { socket } = this;
    if (!socket || socket.connected || this.connectionState() === 'unauthorized') {
      return;
    }
    this.clearReconnect();
    this.attempt = 0;
    this.connectionState.set('connecting');
    socket.connect();
  };

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.connectionState() === 'unauthorized') {
      return;
    }
    if (this.connectionState() !== 'connected') {
      this.connectionState.set('disconnected');
    }
    const delay = backoffDelay(this.attempt, this.random);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      const { socket } = this;
      if (!socket || socket.connected || this.connectionState() === 'unauthorized') {
        return;
      }
      this.connectionState.set('connecting');
      socket.connect();
    }, delay);
  }

  /** The session is gone: stop for good and show the sign-in link (legacy `unauthorized`). */
  private stopUnauthorized(): void {
    this.clearReconnect();
    this.connectionState.set('unauthorized');
    this.socket?.disconnect();
  }
}

/**
 * Delay before reconnection attempt `attempt` (0 for the first retry), in milliseconds: "full
 * jitter", a uniform value between 0 and `baseMs * 2^attempt` capped at `capMs` (legacy
 * `messaging.backoff.ts`: 1 s base, 30 s cap), so clients that lost the server together do not
 * reconnect in lockstep.
 */
export function backoffDelay(
  attempt: number,
  random: () => number,
  baseMs = 1000,
  capMs = 30_000,
): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.min(capMs, Math.floor(random() * ceiling));
}

/** `data.code` of a refused handshake (`connect_error`), when the server sent one. */
function handshakeErrorCode(error: unknown): null | string {
  if (typeof error !== 'object' || error === null || !('data' in error)) {
    return null;
  }
  const { data } = error;
  if (
    typeof data === 'object' &&
    data !== null &&
    'code' in data &&
    typeof data.code === 'string'
  ) {
    return data.code;
  }
  return null;
}

function toggled(current: readonly number[] | undefined, userId: number, on: boolean): number[] {
  const next = new Set(current ?? []);
  if (on) {
    next.add(userId);
  } else {
    next.delete(userId);
  }
  return [...next];
}
