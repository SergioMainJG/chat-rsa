import { describe, expect, test } from 'bun:test';

import type { SenderKeyEnvelopeView } from '../../../shared/contracts/messaging.contract.ts';
import type { ChatControllerDeps } from './chat.controller.ts';

import { settle } from '../connection/messaging.connection.test-support.ts';
import { InMemoryKeyStore, type SigningIdentity } from '../crypto/messaging.crypto.key-store.ts';
import {
  exportPublicKey,
  generateIdentityKeyPair,
  generateSigningKeyPair,
} from '../crypto/messaging.crypto.primitives.ts';
import { SenderKeySession } from '../crypto/messaging.crypto.session.ts';
import { isSenderKeyEnvelopeView } from './chat.api.guards.ts';
import {
  controllerHarness,
  SELF_PUBLIC_KEY,
  SELF_SIGNING_PUBLIC_KEY,
  storedMessage,
} from './chat.controller.test-support.ts';

// S5 (finding 4): a member whose identity key changed pauses only that room, shows the notice, and
// "Trust new key" re-pins the key and lets the paused messages go out.

const R1 = { id: 'r1', keyEpoch: 1, memberIds: [1, 2], name: 'general' };
const R2 = { id: 'r2', keyEpoch: 1, memberIds: [1, 3], name: 'other' };
const BOB_NOTICE = 'The security key of bob changed. Messages to this room are paused until you trust the new key.';

type Harness = ReturnType<typeof controllerHarness>;

function ack(harness: Harness, index: number, id: string): void {
  const frame = harness.connection.sends()[index];
  const key = frame?.idempotencyKey ?? '';
  harness.connection.receive({
    duplicate: false,
    idempotencyKey: key,
    message: storedMessage({ id, idempotencyKey: key, roomId: frame?.roomId ?? 'r1', senderId: 1 }),
    type: 'message.ack',
  });
}

async function exportPublicKeyBase64(key: CryptoKey): Promise<string> {
  const bytes = await exportPublicKey(key);
  return bytes.toBase64();
}

/** A version 3 identity: the X25519 pair and the Ed25519 signing pair. */
async function fullIdentity(): Promise<SigningIdentity> {
  const identity = await generateIdentityKeyPair();
  const signing = await generateSigningKeyPair();
  return { ...identity, signingPrivateKey: signing.privateKey, signingPublicKey: signing.publicKey };
}

function parseUploadedEnvelopes(body: unknown, roomId: string, senderId: number): SenderKeyEnvelopeView[] {
  if (typeof body !== 'object' || body === null || !('envelopes' in body) || !('keyEpoch' in body)) {
    return [];
  }
  const { envelopes, keyEpoch } = body;
  if (typeof keyEpoch !== 'number' || !Array.isArray(envelopes)) {
    return [];
  }
  const parsed: SenderKeyEnvelopeView[] = [];
  for (const item of envelopes) {
    if (typeof item === 'object' && item !== null) {
      const candidate: unknown = { ...item, keyEpoch, roomId, senderId };
      if (isSenderKeyEnvelopeView(candidate)) {
        parsed.push(candidate);
      }
    }
  }
  return parsed;
}

async function queuedTexts(harness: Harness): Promise<string[]> {
  const queued = await harness.outbox.list();
  return queued.map((item) => item.text);
}

function realCrypto(session: SenderKeySession): ChatControllerDeps['crypto'] {
  return {
    decrypt: session.decrypt.bind(session),
    encrypt: session.encrypt.bind(session),
    prepareEpoch: session.prepareEpoch.bind(session),
    resetSenderChainKey: session.resetSenderChainKey.bind(session),
    trustIdentityKeys: session.trustIdentityKeys.bind(session),
    verifyIdentityKeys: session.verifyIdentityKeys.bind(session),
  };
}

async function runTimers(harness: Harness, rounds: number): Promise<void> {
  for (let round = 0; round < rounds && harness.timers.delays().length > 0; round += 1) {
    harness.timers.runNext();
    // Sequential on purpose: each timer round must finish before the next one fires.
    // eslint-disable-next-line no-await-in-loop
    await settle();
    // eslint-disable-next-line no-await-in-loop
    await settle();
  }
}

async function started(pins: Record<number, string> = {}): Promise<{ harness: Harness; prepared: string[] }> {
  const prepared: string[] = [];
  const harness = controllerHarness({
    crypto: {
      prepareEpoch: async ({ roomId }) => {
        prepared.push(roomId);
        return [];
      },
    },
    rooms: [R1, R2],
  });
  harness.routes['GET /api/rooms/r1/members'] = () =>
    Response.json([
      { id: 1, name: 'alice' },
      { id: 2, name: 'bob' },
    ]);
  await Promise.all(Object.entries(pins).map(async ([userId, key]) => harness.keys.savePinnedKey(Number(userId), key)));
  await harness.controller.start('r1');
  harness.connection.goOnline(['r1', 'r2']);
  await settle();
  await settle();
  return { harness, prepared };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const poll = async (): Promise<void> => {
    if (await predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 2);
    });
    await poll();
  };
  await poll();
}

describe('identity key pinning in the chat', () => {
  test('first sight pins the other members and the message is sent', async () => {
    const { harness } = await started();

    await harness.controller.send('hello');
    await settle();

    expect(harness.connection.sends().map((frame) => frame.roomId)).toEqual(['r1']);
    expect(await harness.keys.getPinnedKey(2)).toBe('pk2.spk2');
    expect(harness.view.keyWarnings).toEqual([]);
  });

  test('the same pinned keys keep sending', async () => {
    const { harness } = await started({ 2: 'pk2.spk2' });

    await harness.controller.send('hello');
    await settle();

    expect(harness.connection.sends().map((frame) => frame.roomId)).toEqual(['r1']);
    expect(harness.view.keyWarnings).toEqual([]);
  });

  test('a pin from before signing keys with the same X25519 key keeps sending and gains the signing key (F-01)', async () => {
    const { harness } = await started({ 2: 'pk2' });

    await harness.controller.send('hello');
    await settle();

    expect(harness.connection.sends().map((frame) => frame.roomId)).toEqual(['r1']);
    expect(harness.view.keyWarnings).toEqual([]);
    expect(await harness.keys.getPinnedKey(2)).toBe('pk2.spk2');
  });

  test('a changed signing key with the same X25519 key pauses the room with the same notice (F-01)', async () => {
    const { harness, prepared } = await started({ 2: 'pk2.old-signing-key' });

    expect(harness.view.keyWarnings).toEqual([BOB_NOTICE]);
    await harness.controller.send('to r1');
    await settle();

    expect(prepared).not.toContain('r1');
    expect(harness.connection.sends()).toEqual([]);
    expect(await harness.keys.getPinnedKey(2)).toBe('pk2.old-signing-key');

    await harness.controller.trustNewKeys('r1');
    await settle();
    await settle();

    expect(await harness.keys.getPinnedKey(2)).toBe('pk2.spk2');
    expect(harness.view.keyWarnings).toEqual([]);
  });

  test('a substituted own signing key shows the own-key notice and blocks the room (F-10)', async () => {
    const prepared: string[] = [];
    const harness = controllerHarness({
      crypto: {
        prepareEpoch: async ({ roomId }) => {
          prepared.push(roomId);
          return [];
        },
      },
      rooms: [R1],
    });
    harness.routes['GET /api/rooms/r1/keys'] = () =>
      Response.json([
        { publicKey: SELF_PUBLIC_KEY, signingPublicKey: 'server-substituted-signing-key', userId: 1 },
        { publicKey: 'pk2', signingPublicKey: 'spk2', userId: 2 },
      ]);
    await harness.controller.start('r1');
    harness.connection.goOnline(['r1']);
    await settle();
    await settle();

    expect(prepared).toEqual([]);
    expect(harness.view.keyWarnings).toEqual([]);
    expect(harness.view.securityNotices).toEqual([
      "Your account's key changed on another device or was replaced by the server. This device cannot send in this room.",
    ]);
  });

  test('a changed key pauses only that room and shows the notice', async () => {
    const { harness, prepared } = await started({ 2: 'old2' });

    expect(harness.view.keyWarnings).toEqual([BOB_NOTICE]);
    await harness.controller.send('to r1');
    await settle();
    await harness.controller.openRoom('r2');
    expect(harness.view.keyWarnings).toEqual([]);
    await harness.controller.send('to r2');
    await settle();
    await runTimers(harness, 1);

    expect(prepared).not.toContain('r1');
    expect(harness.requests.filter((request) => request.includes('/rooms/r1/sender-keys'))).toEqual([]);
    expect(harness.connection.sends().map((frame) => frame.roomId)).toEqual(['r2']);
    ack(harness, 0, 'm2');
    await settle();
    expect(await queuedTexts(harness)).toEqual(['to r1']);
    expect(await harness.keys.getPinnedKey(2)).toBe('old2');
    expect(harness.view.notices).toEqual([]);

    await harness.controller.openRoom('r1');
    expect(harness.view.keyWarnings).toEqual([BOB_NOTICE]);
  });

  test('trusting the new key re-pins it, clears the notice and sends the paused message', async () => {
    const { harness, prepared } = await started({ 2: 'old2' });
    await harness.controller.send('paused');
    await settle();
    await runTimers(harness, 1);
    expect(harness.connection.sends()).toEqual([]);

    await harness.controller.trustNewKeys('r1');
    await settle();
    await settle();

    expect(await harness.keys.getPinnedKey(2)).toBe('pk2.spk2');
    expect(harness.view.keyWarnings).toEqual([]);
    expect(prepared).toContain('r1');
    const sent = harness.connection.sends();
    expect(sent.map((frame) => [frame.roomId, frame.ciphertext])).toEqual([['r1', 'paused']]);
    ack(harness, 0, 'm1');
    await settle();
    expect(await queuedTexts(harness)).toEqual([]);
  });

  test('trustNewKeys without a room trusts the open room', async () => {
    const { harness } = await started({ 2: 'old2' });

    await harness.controller.trustNewKeys();
    await settle();

    expect(await harness.keys.getPinnedKey(2)).toBe('pk2.spk2');
    expect(harness.view.keyWarnings).toEqual([]);
  });

  test('a matching own key is never pinned and never warns, while a substituted own key shows a distinct notice with no Trust new key warning (F-10)', async () => {
    const { harness } = await started({ 1: 'not my key' });

    await harness.controller.send('hello');
    await settle();

    expect(harness.view.keyWarnings).toEqual([]);
    expect(harness.view.notices).toEqual([]);
    expect(harness.connection.sends().map((frame) => frame.roomId)).toEqual(['r1']);
    expect(await harness.keys.getPinnedKey(1)).toBe('not my key');
    const fresh = await started();
    expect(await fresh.harness.keys.getPinnedKey(1)).toBeNull();

    const prepared: string[] = [];
    const attacked = controllerHarness({
      crypto: {
        prepareEpoch: async ({ roomId }) => {
          prepared.push(roomId);
          return [];
        },
      },
      rooms: [R1, R2],
    });
    attacked.routes['GET /api/rooms/r1/keys'] = () =>
      Response.json([
        { publicKey: 'server-substituted-self-key', signingPublicKey: SELF_SIGNING_PUBLIC_KEY, userId: 1 },
        { publicKey: 'pk2', signingPublicKey: 'spk2', userId: 2 },
      ]);
    await attacked.controller.start('r1');
    attacked.connection.goOnline(['r1', 'r2']);
    await settle();
    await settle();

    const ownNotice =
      "Your account's key changed on another device or was replaced by the server. This device cannot send in this room.";
    expect(prepared).toEqual(['r2']);
    expect(attacked.view.keyWarnings).toEqual([]);
    expect(attacked.view.notices).toEqual([]);
    expect(attacked.view.securityNotices).toEqual([ownNotice]);

    // A transient notice or switching rooms does not corrupt or leak the per-room security notice.
    attacked.connection.receive({ code: 'rate_limited', message: 'slow down', ref: null, type: 'error' });
    expect(attacked.view.securityNotices).toEqual([ownNotice]);
    await attacked.controller.openRoom('r2');
    expect(attacked.view.securityNotices).toEqual([]);
    await attacked.controller.openRoom('r1');
    expect(attacked.view.securityNotices).toEqual([ownNotice]);

    await attacked.controller.trustNewKeys('r1');
    await settle();
    expect(prepared).toEqual(['r2']);
    expect(attacked.view.keyWarnings).toEqual([]);
    await attacked.controller.send('blocked');
    await settle();
    expect(attacked.connection.sends()).toEqual([]);
  });

  test('a chain-key conflict shows a deduplicated per-room security notice and recovers after resolveKeyConflicts (F-01)', async () => {
    let conflicted = true;
    const resetCalls: Array<{ keyEpoch: number; roomId: string; selfId: number; senderId: number }> = [];
    const harness = controllerHarness({
      crypto: {
        decrypt: async (message) =>
          conflicted
            ? {
                keyEpoch: message.keyEpoch,
                kind: 'key-conflict',
                roomId: message.roomId,
                senderId: message.senderId,
              }
            : { kind: 'ok', text: `recovered:${message.ciphertext}` },
        resetSenderChainKey: async (input) => {
          resetCalls.push(input);
          conflicted = false;
        },
      },
      rooms: [R1, R2],
    });
    harness.routes['GET /api/rooms/r1/members'] = () =>
      Response.json([
        { id: 1, name: 'alice' },
        { id: 2, name: 'bob' },
      ]);
    await harness.controller.start('r1');
    harness.connection.goOnline(['r1', 'r2']);
    await settle();

    const conflictText = 'Conflicting encryption keys were received for bob. This message was hidden for safety.';
    harness.connection.receive({
      message: storedMessage({ ciphertext: 'genuine', id: 'm-conflict', idempotencyKey: 'k-conflict', senderId: 2 }),
      type: 'message.new',
    });
    await settle();
    // Retrying sender-keys.available does not duplicate the conflict notice.
    harness.connection.receive({ keyEpoch: 1, roomId: 'r1', senderId: 2, type: 'sender-keys.available' });
    await settle();

    expect(harness.view.notices).toEqual([]);
    expect(harness.view.securityNotices).toEqual([conflictText]);
    expect(harness.view.messages.map((item) => item.text)).toEqual(['Unable to decrypt']);

    await harness.controller.openRoom('r2');
    expect(harness.view.securityNotices).toEqual([]);
    await harness.controller.openRoom('r1');
    expect(harness.view.securityNotices).toEqual([conflictText]);

    await harness.controller.resolveKeyConflicts('r1');
    await settle();

    expect(resetCalls).toEqual([{ keyEpoch: 1, roomId: 'r1', selfId: 1, senderId: 2 }]);
    expect(harness.view.securityNotices).toEqual([]);
    expect(harness.view.messages.map((item) => item.text)).toEqual(['recovered:genuine']);
  });

  test('a member without an identity key still holds the room back without a key warning', async () => {
    const harness = controllerHarness({ rooms: [R1] });
    harness.routes['GET /api/rooms/r1/keys'] = () =>
      Response.json([{ publicKey: SELF_PUBLIC_KEY, signingPublicKey: SELF_SIGNING_PUBLIC_KEY, userId: 1 }]);
    await harness.controller.start('r1');
    harness.connection.goOnline(['r1']);
    await settle();

    await harness.controller.send('waiting');
    await settle();
    await runTimers(harness, 1);

    expect(harness.connection.sends()).toEqual([]);
    expect(harness.view.keyWarnings).toEqual([]);
    expect(await queuedTexts(harness)).toEqual(['waiting']);
  });

  test('real SenderKeySession surfaces key-conflict notice and recovers after resolveKeyConflicts', async () => {
    const aliceIdentity = await fullIdentity();
    const bobIdentity = await fullIdentity();
    const charlieIdentity = await fullIdentity();
    const alicePublicKey = await exportPublicKeyBase64(aliceIdentity.publicKey);
    const aliceSigningKey = await exportPublicKeyBase64(aliceIdentity.signingPublicKey);
    const bobPublicKey = await exportPublicKeyBase64(bobIdentity.publicKey);
    const bobSigningKey = await exportPublicKeyBase64(bobIdentity.signingPublicKey);
    const charliePublicKey = await exportPublicKeyBase64(charlieIdentity.publicKey);
    const charlieSigningKey = await exportPublicKeyBase64(charlieIdentity.signingPublicKey);

    const aliceStore = new InMemoryKeyStore(aliceIdentity);
    const aliceSession = new SenderKeySession(aliceStore);
    const forgedBobSession = new SenderKeySession(new InMemoryKeyStore(bobIdentity));
    const genuineBobSession = new SenderKeySession(new InMemoryKeyStore(bobIdentity));

    const r1Members = [
      { publicKeyBase64: alicePublicKey, signingPublicKeyBase64: aliceSigningKey, userId: 1 },
      { publicKeyBase64: bobPublicKey, signingPublicKeyBase64: bobSigningKey, userId: 2 },
    ];
    const forgedEnvelopes = await forgedBobSession.prepareEpoch({
      keyEpoch: 1,
      members: r1Members,
      roomId: 'r1',
      selfId: 2,
    });
    const genuineEnvelopes = await genuineBobSession.prepareEpoch({
      keyEpoch: 1,
      members: r1Members,
      roomId: 'r1',
      selfId: 2,
    });
    const forgedForAlice = forgedEnvelopes.find((envelope) => envelope.recipientId === 1);
    const genuineForAlice = genuineEnvelopes.find((envelope) => envelope.recipientId === 1);
    if (!forgedForAlice || !genuineForAlice) {
      throw new Error('Expected sender-key envelopes for Alice');
    }

    const forgedCipher = await forgedBobSession.encrypt({
      idempotencyKey: 'k-forged',
      keyEpoch: 1,
      roomId: 'r1',
      selfId: 2,
      text: 'spoofed first',
    });
    const genuineCipher = await genuineBobSession.encrypt({
      idempotencyKey: 'k-genuine',
      keyEpoch: 1,
      roomId: 'r1',
      selfId: 2,
      text: 'genuine bob message',
    });

    let activeEnvelope = forgedForAlice;
    const harness = controllerHarness({
      crypto: realCrypto(aliceSession),
      rooms: [R1, R2],
    });
    harness.routes['GET /api/rooms/r1/keys'] = () =>
      Response.json([
        { publicKey: alicePublicKey, signingPublicKey: aliceSigningKey, userId: 1 },
        { publicKey: bobPublicKey, signingPublicKey: bobSigningKey, userId: 2 },
      ]);
    harness.routes['GET /api/rooms/r2/keys'] = () =>
      Response.json([
        { publicKey: alicePublicKey, signingPublicKey: aliceSigningKey, userId: 1 },
        { publicKey: charliePublicKey, signingPublicKey: charlieSigningKey, userId: 3 },
      ]);
    harness.routes['GET /api/rooms/r1/members'] = () =>
      Response.json([
        { id: 1, name: 'alice' },
        { id: 2, name: 'bob' },
      ]);
    harness.routes['GET /api/rooms/r1/sender-keys?keyEpoch=1'] = () =>
      Response.json([{ ...activeEnvelope, senderId: 2 }]);

    await harness.controller.start('r1');
    harness.connection.goOnline(['r1', 'r2']);
    await waitFor(async () => (await aliceStore.getChainKey({ keyEpoch: 1, roomId: 'r1', senderId: 1 })) !== null);

    // First message caches the forged chain key for Bob in epoch 1.
    harness.connection.receive({
      message: storedMessage({
        ...forgedCipher,
        createdAt: '2026-11-12T10:00:00.000Z',
        id: '019a0000-0000-7000-8000-000000000010',
        idempotencyKey: 'k-forged',
        senderId: 2,
      }),
      type: 'message.new',
    });
    await waitFor(() => harness.view.messages.length === 1);

    // Note: expecting 'spoofed first' to render pins the open sender-signature half of F-01;
    // update this assertion once sender identity signatures reject unsigned envelopes.
    expect(harness.view.securityNotices).toEqual([]);
    expect(harness.view.messages.map((item) => item.text)).toEqual(['spoofed first']);

    // Server now serves Bob's genuine envelope and notifies the room; real SenderKeySession detects the conflict.
    activeEnvelope = genuineForAlice;
    harness.connection.receive({ keyEpoch: 1, roomId: 'r1', senderId: 2, type: 'sender-keys.available' });
    harness.connection.receive({
      message: storedMessage({
        ...genuineCipher,
        createdAt: '2026-11-12T10:00:01.000Z',
        id: '019a0000-0000-7000-8000-000000000011',
        idempotencyKey: 'k-genuine',
        senderId: 2,
      }),
      type: 'message.new',
    });
    await waitFor(() => harness.view.securityNotices.length > 0 && harness.view.messages.length === 2);

    const conflictText = 'Conflicting encryption keys were received for bob. This message was hidden for safety.';
    expect(harness.view.notices).toEqual([]);
    expect(harness.view.securityNotices).toEqual([conflictText]);
    expect(harness.view.messages.map((item) => item.text)).toEqual(['spoofed first', 'Unable to decrypt']);

    await harness.controller.resolveKeyConflicts('r1');
    await waitFor(() => harness.view.securityNotices.length === 0);

    expect(harness.view.securityNotices).toEqual([]);
    expect(harness.view.messages.map((item) => item.text)).toEqual(['spoofed first', 'genuine bob message']);
  });

  test('real SenderKeySession surfaces own-key mismatch notice and fails closed on send', async () => {
    const aliceIdentity = await fullIdentity();
    const replacedIdentity = await fullIdentity();
    const bobIdentity = await fullIdentity();
    const charlieIdentity = await fullIdentity();
    const alicePublicKey = await exportPublicKeyBase64(aliceIdentity.publicKey);
    const aliceSigningKey = await exportPublicKeyBase64(aliceIdentity.signingPublicKey);
    const replacedPublicKey = await exportPublicKeyBase64(replacedIdentity.publicKey);
    const replacedSigningKey = await exportPublicKeyBase64(replacedIdentity.signingPublicKey);
    const bobPublicKey = await exportPublicKeyBase64(bobIdentity.publicKey);
    const bobSigningKey = await exportPublicKeyBase64(bobIdentity.signingPublicKey);
    const charliePublicKey = await exportPublicKeyBase64(charlieIdentity.publicKey);
    const charlieSigningKey = await exportPublicKeyBase64(charlieIdentity.signingPublicKey);

    const aliceStore = new InMemoryKeyStore(aliceIdentity);
    const aliceSession = new SenderKeySession(aliceStore);
    const charlieSession = new SenderKeySession(new InMemoryKeyStore(charlieIdentity));
    await charlieSession.verifyIdentityKeys({
      members: [
        { publicKeyBase64: alicePublicKey, signingPublicKeyBase64: aliceSigningKey, userId: 1 },
        { publicKeyBase64: charliePublicKey, signingPublicKeyBase64: charlieSigningKey, userId: 3 },
      ],
      selfId: 3,
    });
    const uploadedR2Envelopes: SenderKeyEnvelopeView[] = [];
    const harness = controllerHarness({
      crypto: realCrypto(aliceSession),
      rooms: [R1, R2],
    });
    harness.routes['GET /api/rooms/r1/keys'] = () =>
      Response.json([
        { publicKey: replacedPublicKey, signingPublicKey: replacedSigningKey, userId: 1 },
        { publicKey: bobPublicKey, signingPublicKey: bobSigningKey, userId: 2 },
      ]);
    harness.routes['GET /api/rooms/r2/keys'] = () =>
      Response.json([
        { publicKey: alicePublicKey, signingPublicKey: aliceSigningKey, userId: 1 },
        { publicKey: charliePublicKey, signingPublicKey: charlieSigningKey, userId: 3 },
      ]);
    harness.routes['POST /api/rooms/r2/sender-keys'] = (body) => {
      uploadedR2Envelopes.push(...parseUploadedEnvelopes(body, 'r2', 1));
      return new Response(null, { status: 204 });
    };

    await harness.controller.start('r1');
    harness.connection.goOnline(['r1', 'r2']);
    await waitFor(
      async () =>
        harness.view.securityNotices.length > 0 &&
        (await aliceStore.getChainKey({ keyEpoch: 1, roomId: 'r2', senderId: 1 })) !== null,
    );

    const ownNotice =
      "Your account's key changed on another device or was replaced by the server. This device cannot send in this room.";
    expect(harness.view.keyWarnings).toEqual([]);
    expect(harness.view.notices).toEqual([]);
    expect(harness.view.securityNotices).toEqual([ownNotice]);
    expect(await aliceStore.getChainKey({ keyEpoch: 1, roomId: 'r1', senderId: 1 })).toBeNull();
    expect(await aliceStore.getChainKey({ keyEpoch: 1, roomId: 'r2', senderId: 1 })).not.toBeNull();
    expect(harness.requests.filter((request) => request === 'POST /api/rooms/r1/sender-keys')).toEqual([]);
    expect(harness.requests.filter((request) => request === 'POST /api/rooms/r2/sender-keys')).toHaveLength(1);

    // Sending in r1 stays blocked; switching to r2 clears the notice and encrypts with real SenderKeySession.
    await harness.controller.send('blocked in r1');
    await settle();
    expect(harness.connection.sends()).toEqual([]);

    await harness.controller.openRoom('r2');
    expect(harness.view.securityNotices).toEqual([]);
    await harness.controller.send('allowed in r2');
    await runTimers(harness, 1);
    await waitFor(() => harness.connection.sends().length === 1);

    const [sentR2] = harness.connection.sends();
    if (!sentR2) {
      throw new Error('Expected one sent frame in r2');
    }
    expect(sentR2.roomId).toBe('r2');
    const charlieEnvelope = uploadedR2Envelopes.find((envelope) => envelope.recipientId === 3) ?? null;
    expect(charlieEnvelope).not.toBeNull();
    const decryptedByCharlie = await charlieSession.decrypt(
      storedMessage({
        authTag: sentR2.authTag,
        chainIndex: sentR2.chainIndex,
        ciphertext: sentR2.ciphertext,
        idempotencyKey: sentR2.idempotencyKey,
        iv: sentR2.iv,
        keyEpoch: sentR2.keyEpoch,
        roomId: sentR2.roomId,
        senderId: 1,
        signature: sentR2.signature,
      }),
      async () => charlieEnvelope,
      3,
    );
    expect(decryptedByCharlie).toEqual({ kind: 'ok', text: 'allowed in r2' });

    ack(harness, 0, 'm-r2');
    await settle();
    expect(await queuedTexts(harness)).toEqual(['blocked in r1']);
  });

  test('omitting selfId from the room roster shows the own-key notice and blocks sending for both roster shapes (F-20)', async () => {
    const aliceIdentity = await fullIdentity();
    const bobIdentity = await fullIdentity();
    const bobPublicKey = await exportPublicKeyBase64(bobIdentity.publicKey);
    const bobSigningKey = await exportPublicKeyBase64(bobIdentity.signingPublicKey);
    const ownNotice =
      "Your account's key changed on another device or was replaced by the server. This device cannot send in this room.";

    const cases = [
      { memberIds: [1, 2], name: 'memberIds includes selfId' },
      { memberIds: [2], name: 'memberIds omits selfId too' },
    ];

    await Promise.all(
      cases.map(async ({ memberIds }) => {
        const aliceStore = new InMemoryKeyStore(aliceIdentity);
        const aliceSession = new SenderKeySession(aliceStore);
        const room = { id: 'r1', keyEpoch: 1, memberIds, name: 'general' };
        const harness = controllerHarness({
          crypto: realCrypto(aliceSession),
          rooms: [room],
        });
        harness.routes['GET /api/rooms/r1/keys'] = () =>
          Response.json([{ publicKey: bobPublicKey, signingPublicKey: bobSigningKey, userId: 2 }]);

        await harness.controller.start('r1');
        harness.connection.goOnline(['r1']);
        await waitFor(() => harness.view.securityNotices.length > 0);

        expect(harness.view.securityNotices).toEqual([ownNotice]);
        expect(harness.view.keyWarnings).toEqual([]);
        expect(await aliceStore.getChainKey({ keyEpoch: 1, roomId: 'r1', senderId: 1 })).toBeNull();
        expect(harness.requests.filter((request) => request === 'POST /api/rooms/r1/sender-keys')).toEqual([]);

        await harness.controller.send('blocked without self key');
        await settle();
        await runTimers(harness, 1);
        expect(harness.connection.sends()).toEqual([]);
        expect(await queuedTexts(harness)).toEqual(['blocked without self key']);
      }),
    );
  });
});
