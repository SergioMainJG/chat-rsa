import type { IdentityKeyView, MessageView, RoomSummary, SenderKeyEnvelopeView } from '@chat-rsa/contracts/messaging';

import { Injector, runInInjectionContext } from '@angular/core';

import { createFakeIndexedDb } from '../testing/fake-indexed-db';
import { ChatCryptoService, IdentityKeyChangedError, RoomKeysNotReadyError } from './chat-crypto.service';
import { INDEXED_DB } from './indexed-db';
import { MessagingApiService } from './messaging-api.service';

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
