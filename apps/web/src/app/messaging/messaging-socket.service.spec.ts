import type { MessageView } from '@chat-rsa/contracts/messaging';

import { Injector, runInInjectionContext } from '@angular/core';

import {
  backoffDelay,
  type ChatSocket,
  MessagingSocketService,
  SOCKET_IO_CONNECT,
  SOCKET_RANDOM,
} from './messaging-socket.service';

const ROOM = 'aaaaaaaa-0000-4000-8000-00000000000a';

const message: MessageView = {
  authTag: 'dGFn',
  chainIndex: 0,
  ciphertext: 'Y2lwaGVy',
  createdAt: '2026-01-01T00:00:00.000Z',
  id: '0190a000-0000-7000-8000-000000000001',
  idempotencyKey: 'f0000000-0000-4000-8000-000000000001',
  iv: 'aXY=',
  keyEpoch: 1,
  roomId: ROOM,
  senderId: 1,
  signature: 'c2ln',
};

/** A Socket.IO client double: the test plays the server by calling `receive`. */
class FakeSocket {
  connectCalls = 0;
  connected = false;
  disconnectCalls = 0;
  readonly emitted: Array<readonly [string, unknown]> = [];
  private readonly handlers = new Map<string, Array<(payload: unknown) => void>>();

  connect(): this {
    this.connectCalls += 1;
    return this;
  }

  disconnect(): this {
    this.disconnectCalls += 1;
    this.connected = false;
    this.receive('disconnect', 'io client disconnect');
    return this;
  }

  emit(event: string, payload: unknown): this {
    this.emitted.push([event, payload]);
    return this;
  }

  on(event: string, handler: (payload: unknown) => void): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    return this;
  }

  receive(event: string, payload?: unknown): void {
    if (event === 'ready') {
      this.connected = true;
    }
    for (const handler of this.handlers.get(event) ?? []) {
      handler(payload);
    }
  }
}

function connectedService(random = 0.5): {
  readonly options: unknown[];
  readonly service: MessagingSocketService;
  readonly socket: FakeSocket;
} {
  const socket = new FakeSocket();
  const options: unknown[] = [];
  const injector = Injector.create({
    providers: [
      {
        provide: SOCKET_IO_CONNECT,
        useValue: (opts: unknown) => {
          options.push(opts);
          // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- minimal Socket.IO client double
          return socket as unknown as ChatSocket;
        },
      },
      { provide: SOCKET_RANDOM, useValue: () => random },
    ],
  });
  const service = runInInjectionContext(injector, () => new MessagingSocketService());
  service.connect();
  return { options, service, socket };
}

describe('MessagingSocketService frame validation (S9 F6)', () => {
  it('uses valid frames', () => {
    const { service, socket } = connectedService();
    socket.receive('ready', { expiresAt: '2026-01-01T00:00:00.000Z', roomIds: [ROOM], userId: 2 });
    socket.receive('message.new', { message });
    socket.receive('presence', { online: true, roomId: ROOM, userId: 1 });
    socket.receive('receipt', { delivered: message.id, read: null, roomId: ROOM, userId: 1 });
    socket.receive('room.rotated', { keyEpoch: 2, roomId: ROOM });

    expect(service.connectionState()).toBe('connected');
    expect(service.latestMessage()).toEqual(message);
    expect(service.onlineByRoom()).toEqual({ [ROOM]: [1] });
    expect(service.receiptsByRoom()).toEqual({ [ROOM]: { 1: { delivered: message.id, read: null } } });
    expect(service.roomRotated()).toEqual({ keyEpoch: 2, roomId: ROOM, seq: 1 });
  });

  it('tracks the session expiry from ready and auth.refreshed, dropping a malformed auth.refreshed', () => {
    const { service, socket } = connectedService();
    expect(service.sessionExpiresAt()).toBeNull();

    socket.receive('ready', { expiresAt: '2026-01-01T00:00:00.000Z', roomIds: [], userId: 2 });
    expect(service.sessionExpiresAt()).toBe('2026-01-01T00:00:00.000Z');

    socket.receive('auth.refreshed', { expiresAt: '2026-01-01T01:00:00.000Z' });
    expect(service.sessionExpiresAt()).toBe('2026-01-01T01:00:00.000Z');

    socket.receive('auth.refreshed', { expiresAt: 7 });
    socket.receive('auth.refreshed', null);
    expect(service.sessionExpiresAt()).toBe('2026-01-01T01:00:00.000Z');
  });

  it('drops malformed frames without throwing or touching state', () => {
    const { service, socket } = connectedService();
    const frames: ReadonlyArray<readonly [string, unknown]> = [
      ['ready', { roomIds: 'all', userId: 2 }],
      ['message.new', null],
      ['message.new', { message: { ...message, senderId: '1' } }],
      ['message.new', { message: { ...message, roomId: '__proto__' } }],
      ['message.ack', { duplicate: false, idempotencyKey: message.idempotencyKey, message: { id: message.id } }],
      ['presence', { online: true, roomId: '__proto__', userId: 1 }],
      ['presence.snapshot', { online: ['1'], roomId: ROOM }],
      ['typing', { active: 'yes', roomId: ROOM, userId: 1 }],
      ['receipt', { delivered: 7, read: null, roomId: ROOM, userId: 1 }],
      ['sender-keys.available', { keyEpoch: -1, roomId: ROOM, senderId: 1 }],
      ['room.rotated', { keyEpoch: '2', roomId: ROOM }],
      ['error', { code: 'teapot', message: 'x', ref: null }],
      ['error', 'auth_failed'],
    ];
    for (const [event, payload] of frames) {
      expect(() => {
        socket.receive(event, payload);
      }).not.toThrow();
    }

    expect(service.connectionState()).toBe('connecting');
    expect(service.latestMessage()).toBeNull();
    expect(service.latestAck()).toBeNull();
    expect(service.onlineByRoom()).toEqual({});
    expect(service.typingByRoom()).toEqual({});
    expect(service.receiptsByRoom()).toEqual({});
    expect(service.senderKeysAvailable()).toBeNull();
    expect(service.roomRotated()).toBeNull();
    expect(service.lastError()).toBeNull();
    expect(Object.getPrototypeOf(service.onlineByRoom())).toBe(Object.prototype);
  });
});

describe('MessagingSocketService reconnection (legacy backoff)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('computes full-jitter delays with a 1 s base and a 30 s cap', () => {
    expect([0, 1, 2, 3, 4, 5, 10].map((attempt) => backoffDelay(attempt, () => 1 - 1e-6))).toEqual([
      999, 1999, 3999, 7999, 15_999, 29_999, 29_999,
    ]);
    expect(backoffDelay(3, () => 0.5)).toBe(4000);
    expect(backoffDelay(0, () => 0)).toBe(0);
  });

  it('turns off Socket.IO reconnection and retries a lost connection with growing backoff, reset by ready', () => {
    const { options, service, socket } = connectedService(0.5);
    expect(options).toEqual([expect.objectContaining({ reconnection: false, withCredentials: true })]);
    socket.receive('ready', { expiresAt: 'x', roomIds: [], userId: 2 });

    socket.connected = false;
    socket.receive('disconnect', 'transport close');
    expect(service.connectionState()).toBe('disconnected');
    vi.advanceTimersByTime(499);
    expect(socket.connectCalls).toBe(0);
    vi.advanceTimersByTime(1);
    expect(socket.connectCalls).toBe(1);
    expect(service.connectionState()).toBe('connecting');

    socket.receive('connect_error', new Error('xhr poll error'));
    vi.advanceTimersByTime(999);
    expect(socket.connectCalls).toBe(1);
    vi.advanceTimersByTime(1);
    expect(socket.connectCalls).toBe(2);

    socket.receive('ready', { expiresAt: 'x', roomIds: [], userId: 2 });
    socket.connected = false;
    socket.receive('disconnect', 'transport close');
    vi.advanceTimersByTime(500);
    expect(socket.connectCalls).toBe(3);
  });

  it('reconnects at once when the browser comes back online', () => {
    const { service, socket } = connectedService(0.9);
    socket.receive('connect_error', new Error('offline'));
    expect(socket.connectCalls).toBe(0);
    window.dispatchEvent(new Event('online'));
    expect(socket.connectCalls).toBe(1);
    expect(service.connectionState()).toBe('connecting');
    // The pending backoff timer was cancelled: no second attempt from it.
    vi.advanceTimersByTime(60_000);
    expect(socket.connectCalls).toBe(1);
    service.disconnect();
  });

  it('stops reconnecting on auth_failed and moves to unauthorized', () => {
    const { service, socket } = connectedService(0.5);
    socket.receive('ready', { expiresAt: 'x', roomIds: [], userId: 2 });
    socket.receive('error', { code: 'auth_failed', message: 'Session revoked', ref: null });
    socket.receive('disconnect', 'io server disconnect');

    expect(service.connectionState()).toBe('unauthorized');
    expect(service.lastError()).toMatchObject({ code: 'auth_failed', message: 'Session revoked', ref: null });
    expect(socket.disconnectCalls).toBe(1);
    vi.advanceTimersByTime(60_000);
    window.dispatchEvent(new Event('online'));
    expect(socket.connectCalls).toBe(0);
    expect(service.connectionState()).toBe('unauthorized');
    service.disconnect();
  });

  it('treats a handshake refused with auth_failed the same way', () => {
    const { service, socket } = connectedService(0.5);
    socket.receive(
      'connect_error',
      Object.assign(new Error('Unauthorized'), { data: { code: 'auth_failed', message: 'Unauthorized', ref: null } }),
    );
    vi.advanceTimersByTime(60_000);
    expect(socket.connectCalls).toBe(0);
    expect(service.connectionState()).toBe('unauthorized');
    service.disconnect();
  });

  it('opens a fresh socket when connect() is called again after an unauthorized stop (review R3-003)', () => {
    const { options, service, socket } = connectedService(0.5);
    socket.receive('error', { code: 'auth_failed', message: 'Session revoked', ref: null });
    expect(service.connectionState()).toBe('unauthorized');

    service.connect();

    expect(options).toHaveLength(2);
    expect(service.connectionState()).toBe('connecting');
    service.disconnect();
  });

  it('keeps a single socket when connect() is called again while it is still usable', () => {
    const { options, service, socket } = connectedService(0.5);
    socket.receive('ready', { expiresAt: 'x', roomIds: [], userId: 2 });

    service.connect();

    expect(options).toHaveLength(1);
    service.disconnect();
  });
});
