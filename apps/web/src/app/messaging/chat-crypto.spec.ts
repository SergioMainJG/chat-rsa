import type { IdentityKeyView, MessageView, RoomSummary, SenderKeyEnvelopeView } from '@chat-rsa/contracts/messaging';

import { Injector, runInInjectionContext } from '@angular/core';

import { createFakeIndexedDb } from '../testing/fake-indexed-db';
import {
  ChatCryptoService,
  IdentityKeyChangedError,
  MEMBER_REFETCH_RETRY_MS,
  MEMBER_REFETCH_TIMEOUT_MS,
  RoomKeysNotReadyError,
} from './chat-crypto.service';
import { INDEXED_DB } from './indexed-db';
import { MessagingApiService } from './messaging-api.service';
import { MESSAGING_LOGGER } from './messaging-logger';

type FakeMessagingApi = Pick<
  MessagingApiService,
  'listIdentityKeys' | 'listMembers' | 'listSenderKeys' | 'publishIdentityKey' | 'uploadSenderKeys'
>;

function createCryptoService(api: FakeMessagingApi, indexedDb: IDBFactory | null = null): ChatCryptoService {
  const injector = Injector.create({
    providers: [
      { provide: MessagingApiService, useValue: api },
      { provide: INDEXED_DB, useValue: indexedDb },
    ],
  });
  return runInInjectionContext(injector, () => new ChatCryptoService());
}

/**
 * Simulates an in-memory server holding identity keys and sender-key envelopes so two independent ChatCryptoService
 * instances (representing two browsers, e.g. Edge and Zen) can run a full E2EE exchange, including late identity
 * publication and cache-miss recovery.
 */
function createFakeServer(): {
  apiFor: (userId: number) => FakeMessagingApi;
  envelopes: SenderKeyEnvelopeView[];
  identities: Map<number, IdentityKeyView>;
  /** The room's current members, as `GET /api/rooms/:id/members` answers them. */
  members: number[];
} {
  const identities = new Map<number, IdentityKeyView>();
  const envelopes: SenderKeyEnvelopeView[] = [];
  const members = [1, 2];

  const apiFor = (userId: number): FakeMessagingApi => ({
    listIdentityKeys: async () => [...identities.values()],
    listMembers: async () => members.map((id) => ({ id, name: `user${id}` })),
    listSenderKeys: async (roomId: string, keyEpoch?: number) =>
      envelopes.filter(
        (env) =>
          env.roomId === roomId && env.recipientId === userId && (keyEpoch === undefined || env.keyEpoch === keyEpoch),
      ),
    publishIdentityKey: async (payload) => {
      const view: IdentityKeyView = {
        publicKey: payload.publicKey,
        signingPublicKey: payload.signingPublicKey,
        userId,
      };
      identities.set(userId, view);
      return view;
    },
    uploadSenderKeys: async (roomId, keyEpoch, batch) => {
      for (const item of batch) {
        // Mirror backend UploadSenderKeysSchema `onUndeclaredKey('reject')`: no roomId/keyEpoch in items.
        expect('roomId' in item).toBe(false);
        expect('keyEpoch' in item).toBe(false);
        envelopes.push({
          ...item,
          keyEpoch,
          roomId,
          senderId: userId,
        });
      }
      return { keyEpoch, stored: batch.length };
    },
  });

  return { apiFor, envelopes, identities, members };
}

describe('ChatCryptoService two-browser E2EE exchange', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2],
    name: 'test',
  };

  it('refuses to burn an epoch before all room members publish identity keys, then exchanges messages cleanly', async () => {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    const zenClient = createCryptoService(server.apiFor(2));

    // Only Edge (user 1) has opened /chat so far; Zen (user 2) has not yet published identity keys.
    await edgeClient.ensureSession(1);
    await expect(edgeClient.encryptForRoom(room, 1, 'hello early')).rejects.toThrow(RoomKeysNotReadyError);

    // Now Zen (user 2) opens /chat and publishes its identity keys.
    await zenClient.ensureSession(2);

    // Edge encrypts two sequential messages.
    const p1 = await edgeClient.encryptForRoom(room, 1, 'Hola desde Edge');
    const p2 = await edgeClient.encryptForRoom(room, 1, 'Segundo mensaje');

    const msg1: MessageView = {
      ...p1,
      createdAt: new Date().toISOString(),
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      senderId: 1,
    };
    const msg2: MessageView = {
      ...p2,
      createdAt: new Date().toISOString(),
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      senderId: 1,
    };

    // Zen decrypts both messages cleanly.
    expect(await zenClient.decryptMessage(msg1, 2, room.memberIds)).toBe('Hola desde Edge');
    expect(await zenClient.decryptMessage(msg2, 2, room.memberIds)).toBe('Segundo mensaje');

    // Zen replies and Edge decrypts without stale empty envelope cache.
    const replyPayload = await zenClient.encryptForRoom(room, 2, 'Hola desde Zen');
    const replyMsg: MessageView = {
      ...replyPayload,
      createdAt: new Date().toISOString(),
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      senderId: 2,
    };
    expect(await edgeClient.decryptMessage(replyMsg, 1, room.memberIds)).toBe('Hola desde Zen');
  });

  it('blocks sending on TOFU identity key change until explicitly trusted (S5)', async () => {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    const zenClient = createCryptoService(server.apiFor(2));

    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);

    // Pin Zen's initial identity key by sending in epoch 1.
    await edgeClient.encryptForRoom(room, 1, 'initial pin');
    expect(edgeClient.changedMembersByRoom()[room.id]).toBeUndefined();

    // Simulate Zen clearing its browser / rotating identity keys on a new device.
    const zenNewDevice = createCryptoService(server.apiFor(2));
    await zenNewDevice.ensureSession(2);

    // Next epoch preparation must fail closed with IdentityKeyChangedError and expose warning state.
    const nextEpochRoom: RoomSummary = { ...room, keyEpoch: 2 };
    await expect(edgeClient.encryptForRoom(nextEpochRoom, 1, 'blocked')).rejects.toThrow(IdentityKeyChangedError);
    expect(edgeClient.changedMembersByRoom()[room.id]).toEqual([2]);

    // Explicitly trusting the changed key unblocks sending and clears the warning.
    await edgeClient.trustChangedKeys(room.id, 1);
    expect(edgeClient.changedMembersByRoom()[room.id]).toBeUndefined();
    const unblocked = await edgeClient.encryptForRoom(nextEpochRoom, 1, 'trusted now');
    expect(unblocked.keyEpoch).toBe(2);
  });
});

function storedRecords(client: ChatCryptoService): unknown[] {
  return client.searchLocalPlaintexts('secreto');
}

describe('ChatCryptoService plaintext cache binding (S9 F1, F-22)', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2],
    name: 'test',
  };
  const otherRoomId = '22222222-2222-4222-8222-222222222222';

  async function decryptedFromEdge(): Promise<{
    readonly message: MessageView;
    readonly server: ReturnType<typeof createFakeServer>;
    readonly zenClient: ChatCryptoService;
  }> {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    const zenClient = createCryptoService(server.apiFor(2));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    const payload = await edgeClient.encryptForRoom(room, 1, 'secreto original');
    const message: MessageView = {
      ...payload,
      createdAt: '2026-01-01T00:00:00.000Z',
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      senderId: 1,
    };
    expect(await zenClient.decryptMessage(message, 2, room.memberIds)).toBe('secreto original');
    return { message, server, zenClient };
  }

  it('decrypts a valid message and stores exactly its record', async () => {
    const { message, zenClient } = await decryptedFromEdge();
    expect(storedRecords(zenClient)).toEqual([
      {
        createdAt: message.createdAt,
        id: message.id,
        idempotencyKey: message.idempotencyKey,
        roomId: room.id,
        senderId: 1,
        text: 'secreto original',
      },
    ]);
  });

  it('refuses cached plaintext for a frame with the same id but another sender and room', async () => {
    const { message, zenClient } = await decryptedFromEdge();
    const before = storedRecords(zenClient);
    const forged: MessageView = {
      ...message,
      ciphertext: 'Z2FyYmFnZQ==',
      roomId: otherRoomId,
      senderId: 3,
    };
    expect(await zenClient.decryptMessage(forged, 2, room.memberIds)).toBeNull();
    expect(zenClient.getCachedPlaintext(forged)).toBeNull();
    expect(storedRecords(zenClient)).toEqual(before);
  });

  it('refuses cached plaintext for a frame reusing the idempotency key under another sender', async () => {
    const { message, zenClient } = await decryptedFromEdge();
    const before = storedRecords(zenClient);
    const forged: MessageView = {
      ...message,
      ciphertext: 'Z2FyYmFnZQ==',
      createdAt: '2026-01-02T00:00:00.000Z',
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      senderId: 2,
    };
    expect(await zenClient.decryptMessage(forged, 2, room.memberIds)).toBeNull();
    expect(zenClient.getCachedPlaintext(forged)).toBeNull();
    expect(storedRecords(zenClient)).toEqual(before);
  });

  it('returns the cached text for a legitimate re-delivery without decrypting again', async () => {
    const { message, server, zenClient } = await decryptedFromEdge();
    const before = storedRecords(zenClient);
    // The ratchet index is consumed and the envelopes are gone: only the cache can answer.
    server.envelopes.length = 0;
    server.identities.clear();
    expect(await zenClient.decryptMessage({ ...message }, 2, room.memberIds)).toBe('secreto original');
    expect(zenClient.getCachedPlaintext({ ...message })).toBe('secreto original');
    expect(storedRecords(zenClient)).toEqual(before);
  });

  it('refuses cached and decrypted text when any one binding field differs, then still serves the exact message', async () => {
    const { message, zenClient } = await decryptedFromEdge();
    const before = storedRecords(zenClient);
    const variants: ReadonlyArray<readonly [string, MessageView]> = [
      ['senderId', { ...message, senderId: 3 }],
      ['roomId', { ...message, roomId: otherRoomId }],
      ['createdAt', { ...message, createdAt: '2026-01-01T00:00:00.001Z' }],
      ['idempotencyKey', { ...message, idempotencyKey: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }],
    ];
    for (const [field, variant] of variants) {
      expect({ field, text: zenClient.getCachedPlaintext(variant) }).toEqual({ field, text: null });
      // eslint-disable-next-line no-await-in-loop -- decryption is sequential
      expect({ field, text: await zenClient.decryptMessage(variant, 2, room.memberIds) }).toEqual({
        field,
        text: null,
      });
      expect(storedRecords(zenClient)).toEqual(before);
    }
    expect(await zenClient.decryptMessage({ ...message }, 2, room.memberIds)).toBe('secreto original');
  });

  it('never resolves an own outbox echo under another sender and forgets the outbox text once stored', async () => {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    const zenClient = createCryptoService(server.apiFor(2));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    const payload = await edgeClient.encryptForRoom(room, 1, 'mi eco');
    const echo: MessageView = {
      ...payload,
      createdAt: '2026-01-01T00:00:00.000Z',
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      senderId: 1,
    };
    const stored = (): unknown[] => edgeClient.searchLocalPlaintexts('mi eco');

    expect(edgeClient.getCachedPlaintext({ ...echo, senderId: 2 })).toBeNull();
    expect(stored()).toEqual([]);

    expect(edgeClient.getCachedPlaintext(echo)).toBe('mi eco');
    expect(stored()).toHaveLength(1);
    // The outbox text is gone: a replay of the same room/sender/key under a new id gets nothing.
    const replay: MessageView = {
      ...echo,
      createdAt: '2026-01-01T00:00:01.000Z',
      id: 'ffffffff-eeee-4eee-8eee-eeeeeeeeeeee',
    };
    expect(edgeClient.getCachedPlaintext(replay)).toBeNull();
    expect(stored()).toHaveLength(1);
    // The echo itself keeps resolving from its stored record.
    expect(edgeClient.getCachedPlaintext({ ...echo })).toBe('mi eco');
  });

  it("resolves the sender's own outbox echo by room, sender and idempotency key", async () => {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    const zenClient = createCryptoService(server.apiFor(2));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    const payload = await edgeClient.encryptForRoom(room, 1, 'mi eco');
    const echo: MessageView = {
      ...payload,
      createdAt: '2026-01-01T00:00:00.000Z',
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      senderId: 1,
    };
    expect(edgeClient.getCachedPlaintext(echo)).toBe('mi eco');
    expect(await edgeClient.decryptMessage(echo, 1, room.memberIds)).toBe('mi eco');
    // Another member reusing that key in the same room never gets the outbox text.
    expect(edgeClient.getCachedPlaintext({ ...echo, senderId: 2 })).toBeNull();
  });
});

describe('ChatCryptoService roster filtered to room members (S9 F2)', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2],
    name: 'test',
  };

  it('never wraps an envelope for, nor pins, a non-member listed in the key roster', async () => {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    const zenClient = createCryptoService(server.apiFor(2));
    const intruder = createCryptoService(server.apiFor(3));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    await intruder.ensureSession(3);

    const payload = await edgeClient.encryptForRoom(room, 1, 'solo miembros');
    expect(server.envelopes.some((env) => env.recipientId === 3)).toBe(false);
    expect(server.envelopes.map((env) => env.recipientId).toSorted((a, b) => a - b)).toEqual([1, 2]);

    // The decrypt path sees the same roster with the intruder in it.
    const message: MessageView = {
      ...payload,
      createdAt: '2026-01-01T00:00:00.000Z',
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      senderId: 1,
    };
    expect(await zenClient.decryptMessage(message, 2, room.memberIds)).toBe('solo miembros');

    // User 3 rotates keys. Had either client pinned the first key, a room that really includes
    // user 3 would now fail with IdentityKeyChangedError.
    const intruderNewDevice = createCryptoService(server.apiFor(3));
    await intruderNewDevice.ensureSession(3);
    const withThree: RoomSummary = { ...room, keyEpoch: 2, memberIds: [1, 2, 3] };
    await expect(edgeClient.encryptForRoom(withThree, 1, 'ahora sí')).resolves.toMatchObject({ keyEpoch: 2 });
    await expect(zenClient.encryptForRoom(withThree, 2, 'ahora sí')).resolves.toMatchObject({ keyEpoch: 2 });
    expect(edgeClient.changedMembersByRoom()[room.id]).toBeUndefined();
    expect(zenClient.changedMembersByRoom()[room.id]).toBeUndefined();
  });
});

/** A message `sender` encrypted in `room`, as the server would deliver it. */
async function sent(
  sender: ChatCryptoService,
  senderId: number,
  room: RoomSummary,
  text: string,
  id: string,
): Promise<MessageView> {
  const payload = await sender.encryptForRoom(room, senderId, text);
  return { ...payload, createdAt: '2026-01-01T00:00:00.000Z', id, senderId };
}

describe('ChatCryptoService key roster per room epoch (S9 F4)', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2],
    name: 'test',
  };

  it('fetches the roster once per epoch for many messages, and again after sender-keys.available and room.rotated', async () => {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    const zenApi = server.apiFor(2);
    let rosterFetches = 0;
    const zenClient = createCryptoService({
      ...zenApi,
      listIdentityKeys: async (roomId: string) => {
        rosterFetches += 1;
        return zenApi.listIdentityKeys(roomId);
      },
    });
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);

    const texts = ['uno', 'dos', 'tres'];
    const batch: MessageView[] = [];
    for (const [index, text] of texts.entries()) {
      // eslint-disable-next-line no-await-in-loop -- the sender's ratchet is sequential
      batch.push(await sent(edgeClient, 1, room, text, `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${index}`));
    }
    const decrypted: Array<null | string> = [];
    for (const message of batch) {
      // eslint-disable-next-line no-await-in-loop -- decryption is sequential
      decrypted.push(await zenClient.decryptMessage(message, 2, room.memberIds));
    }
    expect(decrypted).toEqual(texts);
    expect(rosterFetches).toBe(1);

    zenClient.invalidateEnvelopes(room.id, 1);
    const fourth = await sent(edgeClient, 1, room, 'cuatro', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004');
    expect(await zenClient.decryptMessage(fourth, 2, room.memberIds)).toBe('cuatro');
    expect(rosterFetches).toBe(2);

    await zenClient.pruneOldEpochs(room.id, 1);
    const fifth = await sent(edgeClient, 1, room, 'cinco', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000005');
    expect(await zenClient.decryptMessage(fifth, 2, room.memberIds)).toBe('cinco');
    expect(rosterFetches).toBe(3);
  });
});

describe('ChatCryptoService decrypt path pins room members only (T7b advisory)', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2],
    name: 'test',
  };

  it('never pins a non-member sender of a received message', async () => {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    const zenClient = createCryptoService(server.apiFor(2));
    const intruder = createCryptoService(server.apiFor(3));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    await intruder.ensureSession(3);

    const message = await sent(edgeClient, 1, room, 'hola', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    // The server attributes a frame to user 3, who is in its key roster but not in the room.
    const forged: MessageView = { ...message, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', senderId: 3 };
    expect(await zenClient.decryptMessage(forged, 2, room.memberIds)).toBeNull();
    expect(zenClient.changedMembersByRoom()[room.id]).toBeUndefined();

    // Had the decrypt path pinned user 3's first key, a room that really adds user 3 would now refuse it.
    const intruderNewDevice = createCryptoService(server.apiFor(3));
    await intruderNewDevice.ensureSession(3);
    const withThree: RoomSummary = { ...room, keyEpoch: 2, memberIds: [1, 2, 3] };
    await expect(zenClient.encryptForRoom(withThree, 2, 'ahora sí')).resolves.toMatchObject({ keyEpoch: 2 });
    expect(zenClient.changedMembersByRoom()[room.id]).toBeUndefined();
  });

  it("still decrypts an ex-member's history with the key pinned while they were a member", async () => {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    const zenClient = createCryptoService(server.apiFor(2));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    const first = await sent(edgeClient, 1, room, 'antes', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    const second = await sent(edgeClient, 1, room, 'después', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2');
    expect(await zenClient.decryptMessage(first, 2, room.memberIds)).toBe('antes');
    // User 1 left: the room's members no longer include them, but their pinned key still verifies.
    server.members.splice(0, server.members.length, 2, 3);
    expect(await zenClient.decryptMessage(second, 2, [2, 3])).toBe('después');
  });
});

/** Zen (counting member fetches), Edge and user 3, all with published identities (S9 R20). */
async function r20Clients(): Promise<{
  readonly memberFetches: () => number;
  readonly newcomer: ChatCryptoService;
  readonly server: ReturnType<typeof createFakeServer>;
  readonly zenClient: ChatCryptoService;
}> {
  const server = createFakeServer();
  const zenApi = server.apiFor(2);
  let fetches = 0;
  const zenClient = createCryptoService({
    ...zenApi,
    listMembers: async (roomId: string) => {
      fetches += 1;
      return zenApi.listMembers(roomId);
    },
  });
  const edgeClient = createCryptoService(server.apiFor(1));
  const newcomer = createCryptoService(server.apiFor(3));
  await edgeClient.ensureSession(1);
  await zenClient.ensureSession(2);
  await newcomer.ensureSession(3);
  return { memberFetches: () => fetches, newcomer, server, zenClient };
}

describe('ChatCryptoService refetches the room members for an unknown sender (S9 R20)', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2],
    name: 'test',
  };
  const withThree: RoomSummary = { ...room, keyEpoch: 2, memberIds: [1, 2, 3] };

  it('pins and decrypts a sender who joined after the cached memberIds, with one refetch per room epoch', async () => {
    const { memberFetches, newcomer, server, zenClient } = await r20Clients();
    // User 3 joined (epoch 2), but this client still holds the room's old memberIds.
    server.members.push(3);
    const first = await sent(newcomer, 3, withThree, 'recién llegado', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000031');
    const second = await sent(newcomer, 3, withThree, 'otra vez', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000032');

    expect(await zenClient.decryptMessage(first, 2, room.memberIds)).toBe('recién llegado');
    expect(await zenClient.decryptMessage(second, 2, room.memberIds)).toBe('otra vez');
    expect(memberFetches()).toBe(1);
    expect(zenClient.changedMembersByRoom()[room.id]).toBeUndefined();
  });

  it('still never pins nor decrypts a sender the refetched members do not list (F2), and refetches once', async () => {
    const { memberFetches, newcomer, server, zenClient } = await r20Clients();
    // User 3 is in the key roster and encrypts for an epoch that lists them, but the room never added them.
    const first = await sent(newcomer, 3, withThree, 'intruso', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000033');
    const second = await sent(newcomer, 3, withThree, 'intruso 2', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000034');

    expect(await zenClient.decryptMessage(first, 2, room.memberIds)).toBeNull();
    expect(await zenClient.decryptMessage(second, 2, room.memberIds)).toBeNull();
    expect(memberFetches()).toBe(1);

    // Had user 3 been pinned, a room that really adds them would now refuse their rotated key.
    const newDevice = createCryptoService(server.apiFor(3));
    await newDevice.ensureSession(3);
    await expect(zenClient.encryptForRoom(withThree, 2, 'ahora sí')).resolves.toMatchObject({ keyEpoch: 2 });
    expect(zenClient.changedMembersByRoom()[room.id]).toBeUndefined();
  });
});

describe('ChatCryptoService re-reads the local store after a failed decrypt (F-23)', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2],
    name: 'test',
  };

  it('shows the text another tab stored meanwhile, but never for a frame with another binding', async () => {
    const server = createFakeServer();
    const idb = createFakeIndexedDb();
    const edgeClient = createCryptoService(server.apiFor(1));
    const firstTab = createCryptoService(server.apiFor(2), idb.factory);
    await firstTab.ensureSession(2);
    await edgeClient.ensureSession(1);
    const message = await sent(edgeClient, 1, room, 'de otra pestaña', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

    // The second tab loaded the store before the first tab decrypted the message.
    const secondTab = createCryptoService(server.apiFor(2), idb.factory);
    await secondTab.ensureSession(2);
    expect(await firstTab.decryptMessage(message, 2, room.memberIds)).toBe('de otra pestaña');
    expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toHaveLength(1);

    // The ratchet index is consumed on this device: the second tab can only read the stored text.
    server.envelopes.length = 0;
    const forged: MessageView = { ...message, senderId: 3 };
    expect(await secondTab.decryptMessage(forged, 2, room.memberIds)).toBeNull();
    expect(secondTab.searchLocalPlaintexts('pestaña')).toEqual([]);
    expect(await secondTab.decryptMessage(message, 2, room.memberIds)).toBe('de otra pestaña');
    expect(secondTab.getCachedPlaintext(message)).toBe('de otra pestaña');
    expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toHaveLength(1);
  });
});

describe('ChatCryptoService repairs a stored plaintext that fails the F1 binding (S9 R17)', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2],
    name: 'test',
  };

  it('replaces the mismatching record after a successful decrypt and then serves it from the cache', async () => {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    await edgeClient.ensureSession(1);
    const zenApi = server.apiFor(2);
    let envelopeFetches = 0;
    const zenApiCounting: FakeMessagingApi = {
      ...zenApi,
      listSenderKeys: async (roomId: string, keyEpoch?: number) => {
        envelopeFetches += 1;
        return zenApi.listSenderKeys(roomId, keyEpoch);
      },
    };
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const idempotencyKey = 'f0000000-0000-4000-8000-000000000001';
    // A record under the message id whose createdAt does not match the API's (F1 fails).
    const stale = {
      createdAt: '2026-01-01T00:00:00Z',
      id,
      idempotencyKey,
      roomId: room.id,
      senderId: 1,
      text: 'texto viejo',
    };
    const idb = createFakeIndexedDb({
      'komwasai-plaintexts-2': { stores: { plaintexts: { keyPath: 'id', records: [stale] } }, version: 1 },
    });
    const zenClient = createCryptoService(zenApiCounting, idb.factory);
    await zenClient.ensureSession(2);
    const payload = await edgeClient.encryptForRoom(room, 1, 'texto real', idempotencyKey);
    const message: MessageView = { ...payload, createdAt: '2026-01-01T00:00:00.000Z', id, senderId: 1 };

    // F1: the mismatching record is never shown.
    expect(zenClient.getCachedPlaintext(message)).toBeNull();
    expect(await zenClient.decryptMessage(message, 2, room.memberIds)).toBe('texto real');
    expect(envelopeFetches).toBe(1);

    const repaired = {
      createdAt: message.createdAt,
      id: message.id,
      idempotencyKey: message.idempotencyKey,
      roomId: room.id,
      senderId: 1,
      text: 'texto real',
    };
    expect(zenClient.getCachedPlaintext(message)).toBe('texto real');
    expect(zenClient.searchLocalPlaintexts('texto')).toEqual([repaired]);
    expect(await zenClient.decryptMessage({ ...message }, 2, room.memberIds)).toBe('texto real');
    expect(envelopeFetches).toBe(1);
    await vi.waitFor(() => {
      expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toEqual([repaired]);
    });
  });
});

describe('T7j resilience regressions (R17, R20, F1, F2)', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2],
    name: 'test',
  };
  const withThree: RoomSummary = { ...room, keyEpoch: 2, memberIds: [1, 2, 3] };

  it('P1 (R20, F2): a failed member refetch decrypts nothing, logs no plaintext, and the next message refetches', async () => {
    const server = createFakeServer();
    const zenApi = server.apiFor(2);
    let fetches = 0;
    let fail = true;
    const warnings: string[] = [];
    const injector = Injector.create({
      providers: [
        {
          provide: MessagingApiService,
          useValue: {
            ...zenApi,
            listMembers: async (roomId: string) => {
              fetches += 1;
              if (fail) {
                throw new Error('members unavailable');
              }
              return zenApi.listMembers(roomId);
            },
          },
        },
        { provide: INDEXED_DB, useValue: null },
        { provide: MESSAGING_LOGGER, useValue: { warn: (message: string) => warnings.push(message) } },
      ],
    });
    const zenClient = runInInjectionContext(injector, () => new ChatCryptoService());
    const edgeClient = createCryptoService(server.apiFor(1));
    const newcomer = createCryptoService(server.apiFor(3));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    await newcomer.ensureSession(3);
    server.members.push(3);
    const first = await sent(newcomer, 3, withThree, 'secreto uno', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000041');
    const second = await sent(newcomer, 3, withThree, 'secreto dos', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000042');

    expect(await zenClient.decryptMessage(first, 2, room.memberIds)).toBeNull();
    expect(fetches).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings.join('\n')).not.toContain('secreto');

    fail = false;
    expect(await zenClient.decryptMessage(second, 2, room.memberIds)).toBe('secreto dos');
    expect(fetches).toBe(2);
  });

  it('P2 (R20): room.rotated drops a cached non-member answer, so the members are fetched again', async () => {
    const server = createFakeServer();
    const zenApi = server.apiFor(2);
    let fetches = 0;
    const zenClient = createCryptoService({
      ...zenApi,
      listMembers: async (roomId: string) => {
        fetches += 1;
        return zenApi.listMembers(roomId);
      },
    });
    const edgeClient = createCryptoService(server.apiFor(1));
    const newcomer = createCryptoService(server.apiFor(3));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    await newcomer.ensureSession(3);
    const first = await sent(newcomer, 3, withThree, 'a', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000051');
    const second = await sent(newcomer, 3, withThree, 'b', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000052');

    expect(await zenClient.decryptMessage(first, 2, room.memberIds)).toBeNull();
    server.members.push(3);
    await zenClient.pruneOldEpochs(room.id, 2);
    expect(await zenClient.decryptMessage(second, 2, room.memberIds)).toBe('b');
    expect(fetches).toBe(2);
  });

  it('P3 (F1, R17): a record that differs in any binding field is never shown, and a failed decrypt leaves it stored as it is', async () => {
    const server = createFakeServer();
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const base = {
      createdAt: '2026-01-01T00:00:00.000Z',
      id,
      idempotencyKey: 'f0000000-0000-4000-8000-000000000001',
      roomId: room.id,
      senderId: 1,
      text: 'viejo',
    };
    const view: MessageView = {
      authTag: '',
      chainIndex: 0,
      ciphertext: 'AAAA',
      createdAt: base.createdAt,
      id,
      idempotencyKey: base.idempotencyKey,
      iv: '',
      keyEpoch: 1,
      roomId: room.id,
      senderId: 1,
      signature: '',
    };
    const mismatches = [
      { senderId: 9 },
      { roomId: '22222222-2222-4222-8222-222222222222' },
      { createdAt: '2026-01-01T00:00:00Z' },
      { idempotencyKey: 'f0000000-0000-4000-8000-000000000009' },
      { createdAt: undefined },
      { senderId: undefined },
    ];
    for (const mismatch of mismatches) {
      const stale = { ...base, ...mismatch };
      const idb = createFakeIndexedDb({
        'komwasai-plaintexts-2': { stores: { plaintexts: { keyPath: 'id', records: [stale] } }, version: 1 },
      });
      const zenClient = createCryptoService(server.apiFor(2), idb.factory);
      // eslint-disable-next-line no-await-in-loop -- each case runs against its own store
      await zenClient.ensureSession(2);

      expect(zenClient.getCachedPlaintext(view)).toBeNull();
      // eslint-disable-next-line no-await-in-loop -- each case runs against its own store
      expect(await zenClient.decryptMessage(view, 2, room.memberIds)).toBeNull();
      expect(zenClient.getCachedPlaintext(view)).toBeNull();
      expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toEqual([structuredClone(stale)]);
    }
  });

  it('P4 (F1): a stored record that matches the message is served and never replaced by a decrypt', async () => {
    const server = createFakeServer();
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
    const idempotencyKey = 'f0000000-0000-4000-8000-000000000002';
    const kept = {
      createdAt: '2026-01-01T00:00:00.000Z',
      id,
      idempotencyKey,
      roomId: room.id,
      senderId: 1,
      text: 'guardado',
    };
    const idb = createFakeIndexedDb({
      'komwasai-plaintexts-2': { stores: { plaintexts: { keyPath: 'id', records: [kept] } }, version: 1 },
    });
    const zenClient = createCryptoService(server.apiFor(2), idb.factory);
    const edgeClient = createCryptoService(server.apiFor(1));
    await zenClient.ensureSession(2);
    await edgeClient.ensureSession(1);
    const payload = await edgeClient.encryptForRoom(room, 1, 'real', idempotencyKey);
    const message: MessageView = { ...payload, createdAt: kept.createdAt, id, senderId: 1 };

    expect(await zenClient.decryptMessage(message, 2, room.memberIds)).toBe('guardado');
    expect(zenClient.getCachedPlaintext(message)).toBe('guardado');
    expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toEqual([kept]);
  });
});

/** A ChatCryptoService without IndexedDB whose warnings land in `warnings`. */
function createLoggedCryptoService(api: FakeMessagingApi, warnings: string[]): ChatCryptoService {
  const injector = Injector.create({
    providers: [
      { provide: MessagingApiService, useValue: api },
      { provide: INDEXED_DB, useValue: null },
      { provide: MESSAGING_LOGGER, useValue: { warn: (message: string) => warnings.push(message) } },
    ],
  });
  return runInInjectionContext(injector, () => new ChatCryptoService());
}

describe('ChatCryptoService bounds the members refetch (S9 R25)', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2],
    name: 'test',
  };
  const withThree: RoomSummary = { ...room, keyEpoch: 2, memberIds: [1, 2, 3] };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts the sender as a non-member once the refetch takes MEMBER_REFETCH_TIMEOUT_MS, without stalling the queue', async () => {
    const server = createFakeServer();
    const warnings: string[] = [];
    const called = Promise.withResolvers<null>();
    const zenClient = createLoggedCryptoService(
      {
        ...server.apiFor(2),
        listMembers: async () => {
          called.resolve(null);
          // The members endpoint never answers.
          return Promise.withResolvers<never>().promise;
        },
      },
      warnings,
    );
    const edgeClient = createCryptoService(server.apiFor(1));
    const newcomer = createCryptoService(server.apiFor(3));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    await newcomer.ensureSession(3);
    server.members.push(3);
    const fromNewcomer = await sent(newcomer, 3, withThree, 'lento', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000071');
    const fromEdge = await sent(edgeClient, 1, room, 'detrás', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000072');

    vi.useFakeTimers();
    const settled: Array<readonly [string, null | string]> = [];
    const slow = zenClient.decryptMessage(fromNewcomer, 2, room.memberIds).then((text) => settled.push(['slow', text]));
    const next = zenClient.decryptMessage(fromEdge, 2, room.memberIds).then((text) => settled.push(['next', text]));
    await called.promise;
    await vi.advanceTimersByTimeAsync(MEMBER_REFETCH_TIMEOUT_MS - 1);
    expect(settled).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();

    const deadline = new Promise<'stalled'>((resolve) => {
      setTimeout(() => {
        resolve('stalled');
      }, 1000);
    });
    expect(await Promise.race([Promise.all([slow, next]).then(() => 'done' as const), deadline])).toBe('done');
    expect(settled).toEqual([
      ['slow', null],
      ['next', 'detrás'],
    ]);
    expect(warnings).toEqual([`Could not fetch the members of room ${room.id}`]);
  });

  it('retries a failed refetch once, then not again for the room epoch until MEMBER_REFETCH_RETRY_MS passed', async () => {
    const server = createFakeServer();
    const warnings: string[] = [];
    let fetches = 0;
    const zenClient = createLoggedCryptoService(
      {
        ...server.apiFor(2),
        listMembers: async () => {
          fetches += 1;
          throw new Error('members unavailable');
        },
      },
      warnings,
    );
    const edgeClient = createCryptoService(server.apiFor(1));
    const newcomer = createCryptoService(server.apiFor(3));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    await newcomer.ensureSession(3);
    server.members.push(3);
    const batch: MessageView[] = [];
    for (const index of [1, 2, 3, 4]) {
      // eslint-disable-next-line no-await-in-loop -- the sender's ratchet is sequential
      batch.push(await sent(newcomer, 3, withThree, `n${index}`, `aaaaaaaa-aaaa-4aaa-8aaa-00000000008${index}`));
    }
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });

    const fetchesAfter: number[] = [];
    for (const message of batch.slice(0, 3)) {
      // eslint-disable-next-line no-await-in-loop -- decryption is sequential
      expect(await zenClient.decryptMessage(message, 2, room.memberIds)).toBeNull();
      fetchesAfter.push(fetches);
    }
    expect(fetchesAfter).toEqual([1, 2, 2]);
    expect(warnings).toHaveLength(2);

    vi.setSystemTime(Date.now() + MEMBER_REFETCH_RETRY_MS);
    expect(await zenClient.decryptMessage(batch[3], 2, room.memberIds)).toBeNull();
    expect(fetches).toBe(3);
    expect(zenClient.changedMembersByRoom()[room.id]).toBeUndefined();
  });
});

describe('ChatCryptoService decrypt path reports an own identity key mismatch (S9 R26)', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2],
    name: 'test',
  };

  it("flags the room when the server publishes another key for this user, and clears it once the server's key matches again", async () => {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    const zenClient = createCryptoService(server.apiFor(2));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    const first = await sent(edgeClient, 1, room, 'uno', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000091');
    const second = await sent(edgeClient, 1, room, 'dos', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000092');
    const ownKey = server.identities.get(2);

    // Another device of user 2 replaced the published identity key.
    await createCryptoService(server.apiFor(2)).ensureSession(2);
    expect(await zenClient.decryptMessage(first, 2, room.memberIds)).toBe('uno');
    expect(zenClient.ownKeyMismatchRooms()[room.id]).toBe(true);

    if (ownKey === undefined) {
      throw new Error('user 2 published no identity key');
    }
    server.identities.set(2, ownKey);
    zenClient.invalidateEnvelopes(room.id, 1);
    expect(await zenClient.decryptMessage(second, 2, room.memberIds)).toBe('dos');
    expect(zenClient.ownKeyMismatchRooms()[room.id]).toBeUndefined();
  });

  /** Zen (user 2) sees another device's key for itself; the server then lists no key for user 2. */
  async function flaggedThenOwnKeyMissing(): Promise<{
    readonly second: MessageView;
    readonly zenClient: ChatCryptoService;
  }> {
    const server = createFakeServer();
    const edgeClient = createCryptoService(server.apiFor(1));
    const zenClient = createCryptoService(server.apiFor(2));
    await edgeClient.ensureSession(1);
    await zenClient.ensureSession(2);
    const first = await sent(edgeClient, 1, room, 'uno', 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000c1');
    const second = await sent(edgeClient, 1, room, 'dos', 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000c2');
    await createCryptoService(server.apiFor(2)).ensureSession(2);
    expect(await zenClient.decryptMessage(first, 2, room.memberIds)).toBe('uno');
    expect(zenClient.ownKeyMismatchRooms()[room.id]).toBe(true);

    server.identities.delete(2);
    zenClient.invalidateEnvelopes(room.id, 1);
    return { second, zenClient };
  }

  it('keeps the notice when the roster used to decrypt has no entry for this user, since no own key was checked', async () => {
    const { second, zenClient } = await flaggedThenOwnKeyMissing();

    expect(await zenClient.decryptMessage(second, 2, room.memberIds)).toBe('dos');
    expect(zenClient.ownKeyMismatchRooms()[room.id]).toBe(true);
  });

  it("keeps the notice when this user's own message is decrypted without its own key in the roster", async () => {
    const { second, zenClient } = await flaggedThenOwnKeyMissing();
    const own: MessageView = { ...second, id: 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000c3', senderId: 2 };

    await zenClient.decryptMessage(own, 2, room.memberIds);
    expect(zenClient.ownKeyMismatchRooms()[room.id]).toBe(true);
  });
});

describe('ChatCryptoService merges decrypt-path TOFU warnings (S9 R27)', () => {
  const room: RoomSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    keyEpoch: 1,
    memberIds: [1, 2, 3],
    name: 'test',
  };

  /** Zen pinned users 1 and 3 by sending; `rotate` then publish new keys from other devices. */
  async function pinnedClients(rotate: readonly number[]): Promise<{
    readonly frameFrom: (senderId: number, id: string) => MessageView;
    readonly zenClient: ChatCryptoService;
  }> {
    const server = createFakeServer();
    server.members.push(3);
    const zenClient = createCryptoService(server.apiFor(2));
    for (const userId of [1, 3]) {
      // eslint-disable-next-line no-await-in-loop -- each client publishes in turn
      await createCryptoService(server.apiFor(userId)).ensureSession(userId);
    }
    await zenClient.ensureSession(2);
    const payload = await zenClient.encryptForRoom(room, 2, 'fijar');
    for (const userId of rotate) {
      // eslint-disable-next-line no-await-in-loop -- each new device publishes in turn
      await createCryptoService(server.apiFor(userId)).ensureSession(userId);
    }
    zenClient.invalidateEnvelopes(room.id, 1);
    const frameFrom = (senderId: number, id: string): MessageView => ({
      ...payload,
      createdAt: '2026-01-01T00:00:00.000Z',
      id,
      senderId,
    });
    return { frameFrom, zenClient };
  }

  it('adds each changed sender to the warning without duplicates, and trusting re-pins all of them', async () => {
    const { frameFrom, zenClient } = await pinnedClients([1, 3]);

    await zenClient.decryptMessage(frameFrom(1, 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000a1'), 2, room.memberIds);
    expect(zenClient.changedMembersByRoom()[room.id]).toEqual([1]);
    await zenClient.decryptMessage(frameFrom(3, 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000a2'), 2, room.memberIds);
    expect(zenClient.changedMembersByRoom()[room.id]).toEqual([1, 3]);
    await zenClient.decryptMessage(frameFrom(1, 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000a3'), 2, room.memberIds);
    expect(zenClient.changedMembersByRoom()[room.id]).toEqual([1, 3]);

    await zenClient.trustChangedKeys(room.id, 2);
    expect(zenClient.changedMembersByRoom()[room.id]).toBeUndefined();
    await expect(zenClient.encryptForRoom({ ...room, keyEpoch: 2 }, 2, 'confiado')).resolves.toMatchObject({
      keyEpoch: 2,
    });
  });

  it("never clears another member's warning when an unchanged sender's message is decrypted", async () => {
    const { frameFrom, zenClient } = await pinnedClients([1]);

    await zenClient.decryptMessage(frameFrom(1, 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b1'), 2, room.memberIds);
    expect(zenClient.changedMembersByRoom()[room.id]).toEqual([1]);
    await zenClient.decryptMessage(frameFrom(3, 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b2'), 2, room.memberIds);
    expect(zenClient.changedMembersByRoom()[room.id]).toEqual([1]);
    await expect(zenClient.encryptForRoom({ ...room, keyEpoch: 2 }, 2, 'bloqueado')).rejects.toThrow(
      IdentityKeyChangedError,
    );

    await zenClient.trustChangedKeys(room.id, 2);
    await expect(zenClient.encryptForRoom({ ...room, keyEpoch: 2 }, 2, 'confiado')).resolves.toMatchObject({
      keyEpoch: 2,
    });
  });
});
