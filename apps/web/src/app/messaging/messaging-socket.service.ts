import type { MessageView } from '@chat-rsa/contracts/messaging';

import { Service, signal } from '@angular/core';
import {
  type ClientToServerEvents,
  type MessageSendPayload,
  type ReceiptPayload,
  type ServerToClientEvents,
  SOCKET_IO_PATH,
  type TypingPayload,
} from '@chat-rsa/contracts/messaging-socket';
import { io, type Socket } from 'socket.io-client';

export type ConnectionState = 'connected' | 'connecting' | 'disconnected';

export type RoomRotatedSignal = {
  readonly keyEpoch: number;
  readonly roomId: string;
  readonly seq: number;
};

export type SenderKeysAvailableSignal = {
  readonly keyEpoch: number;
  readonly roomId: string;
  readonly senderId: number;
  readonly seq: number;
};

@Service()
export class MessagingSocketService {
  readonly connectionState = signal<ConnectionState>('disconnected');
  readonly latestMessage = signal<MessageView | null>(null);
  readonly onlineByRoom = signal<Readonly<Record<string, readonly number[]>>>({});
  readonly roomRotated = signal<null | RoomRotatedSignal>(null);
  readonly senderKeysAvailable = signal<null | SenderKeysAvailableSignal>(null);
  readonly typingByRoom = signal<Readonly<Record<string, readonly number[]>>>({});

  private eventSeq = 0;
  private socket: null | Socket<ServerToClientEvents, ClientToServerEvents> = null;

  connect(): void {
    if (this.socket?.connected) {
      return;
    }
    this.connectionState.set('connecting');
    const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io({
      path: SOCKET_IO_PATH,
      transports: ['websocket', 'polling'],
      withCredentials: true,
    });
    this.socket = socket;

    socket.on('ready', () => {
      this.connectionState.set('connected');
    });

    socket.on('disconnect', () => {
      this.connectionState.set('disconnected');
    });

    socket.on('message.new', ({ message }) => {
      this.latestMessage.set(message);
    });

    socket.on('message.ack', ({ message }) => {
      this.latestMessage.set(message);
    });

    socket.on('sender-keys.available', ({ keyEpoch, roomId, senderId }) => {
      this.eventSeq += 1;
      this.senderKeysAvailable.set({ keyEpoch, roomId, senderId, seq: this.eventSeq });
    });

    socket.on('room.rotated', ({ keyEpoch, roomId }) => {
      this.eventSeq += 1;
      this.roomRotated.set({ keyEpoch, roomId, seq: this.eventSeq });
    });

    socket.on('presence.snapshot', ({ online, roomId }) => {
      this.onlineByRoom.update((map) => ({ ...map, [roomId]: online }));
    });

    socket.on('presence', ({ online, roomId, userId }) => {
      this.onlineByRoom.update((map) => {
        const current = new Set(map[roomId] ?? []);
        if (online) {
          current.add(userId);
        } else {
          current.delete(userId);
        }
        return { ...map, [roomId]: [...current] };
      });
    });

    socket.on('typing', ({ active, roomId, userId }) => {
      this.typingByRoom.update((map) => {
        const current = new Set(map[roomId] ?? []);
        if (active) {
          current.add(userId);
        } else {
          current.delete(userId);
        }
        return { ...map, [roomId]: [...current] };
      });
    });
  }

  disconnect(): void {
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
}
