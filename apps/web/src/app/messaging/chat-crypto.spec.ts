import type { IdentityKeyView, MessageView, RoomSummary, SenderKeyEnvelopeView } from '@chat-rsa/contracts/messaging';

import { Injector, runInInjectionContext } from '@angular/core';

import { ChatCryptoService, RoomKeysNotReadyError } from './chat-crypto.service';
import { MessagingApiService } from './messaging-api.service';

type FakeMessagingApi = Pick<
  MessagingApiService,
  'listIdentityKeys' | 'listSenderKeys' | 'publishIdentityKey' | 'uploadSenderKeys'
>;

function createCryptoService(api: FakeMessagingApi): ChatCryptoService {
  const injector = Injector.create({
    providers: [{ provide: MessagingApiService, useValue: api }],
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
} {
  const identities = new Map<number, IdentityKeyView>();
  const envelopes: SenderKeyEnvelopeView[] = [];

  const apiFor = (userId: number): FakeMessagingApi => ({
    listIdentityKeys: async () => [...identities.values()],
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

  return { apiFor, envelopes, identities };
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
    expect(await zenClient.decryptMessage(msg1, 2)).toBe('Hola desde Edge');
    expect(await zenClient.decryptMessage(msg2, 2)).toBe('Segundo mensaje');

    // Zen replies and Edge decrypts without stale empty envelope cache.
    const replyPayload = await zenClient.encryptForRoom(room, 2, 'Hola desde Zen');
    const replyMsg: MessageView = {
      ...replyPayload,
      createdAt: new Date().toISOString(),
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      senderId: 2,
    };
    expect(await edgeClient.decryptMessage(replyMsg, 1)).toBe('Hola desde Zen');
  });
});
