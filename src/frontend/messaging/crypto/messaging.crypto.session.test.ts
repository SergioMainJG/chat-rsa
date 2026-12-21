import { describe, expect, test } from 'bun:test';

import type { MessageView, SenderKeyEnvelopeView } from '../../../shared/contracts/messaging.contract.ts';

import { hasSigningKeys, InMemoryKeyStore, type SigningIdentity } from './messaging.crypto.key-store.ts';
import { exportPublicKey, generateIdentityKeyPair, generateSigningKeyPair } from './messaging.crypto.primitives.ts';
import {
  createChainKey,
  decryptMessage,
  encryptMessage,
  signMessagePayload,
  unwrapChainKey,
  wrapChainKey,
} from './messaging.crypto.sender-keys.ts';
import { type EnvelopeLoader, type SenderKeyEnvelopeUpload, SenderKeySession } from './messaging.crypto.session.ts';

const ROOM = '019a0000-0000-7000-8000-000000000001';
const ALICE = 1;
const BOB = 2;

type Member = {
  readonly id: number;
  readonly publicKeyBase64: string;
  readonly session: SenderKeySession;
  readonly signingPublicKeyBase64: string;
  readonly store: InMemoryKeyStore;
};

type RosterEntry = { publicKeyBase64: string; signingPublicKeyBase64: null | string; userId: number };

/** Plays the server: keeps uploaded envelopes and serves them back by (room, epoch, sender, recipient). */
/** A public key as the 32 raw bytes in base64 that the server lists. */
type PublishedKeys = { readonly publicKey: string; readonly signingPublicKey: string };

class FakeServer {
  private readonly envelopes: SenderKeyEnvelopeView[] = [];

  loaderFor(recipientId: number): EnvelopeLoader {
    return async (roomId, keyEpoch, senderId) =>
      this.envelopes.find(
        (envelope) =>
          envelope.roomId === roomId &&
          envelope.keyEpoch === keyEpoch &&
          envelope.senderId === senderId &&
          envelope.recipientId === recipientId,
      ) ?? null;
  }

  upload(senderId: number, uploads: readonly SenderKeyEnvelopeUpload[]): void {
    for (const upload of uploads) {
      this.envelopes.push({ ...upload, senderId });
    }
  }
}

async function base64Of(publicKey: CryptoKey): Promise<string> {
  const raw = await exportPublicKey(publicKey);
  return raw.toBase64();
}

function entryOf({ id, publicKeyBase64, signingPublicKeyBase64 }: Member): RosterEntry {
  return { publicKeyBase64, signingPublicKeyBase64, userId: id };
}

async function member(id: number, store = new InMemoryKeyStore()): Promise<Member> {
  const session = new SenderKeySession(store);
  let publicKeyBase64 = '';
  let signingPublicKeyBase64 = '';
  await session.ensureIdentity(async (published) => {
    publicKeyBase64 = published.publicKey;
    signingPublicKeyBase64 = published.signingPublicKey;
  });
  return { id, publicKeyBase64, session, signingPublicKeyBase64, store };
}

async function pinRoster(...members: readonly Member[]): Promise<void> {
  const entries = roster(...members);
  await Promise.all(
    members.map(async (user) => user.session.verifyIdentityKeys({ members: entries, selfId: user.id })),
  );
}

function roster(...members: readonly Member[]): RosterEntry[] {
  return members.map((one) => entryOf(one));
}

async function signingIdentityOf(user: Member): Promise<SigningIdentity> {
  const identity = await user.store.getIdentity();
  if (identity === null || !hasSigningKeys(identity)) {
    throw new Error(`Expected signing identity for user ${user.id}`);
  }
  return identity;
}

function view(
  frame: Awaited<ReturnType<SenderKeySession['encrypt']>>,
  overrides: Partial<MessageView> & { readonly idempotencyKey: string; readonly senderId: number },
): MessageView {
  return {
    ...frame,
    createdAt: '2026-11-12T00:00:00.000Z',
    id: '019a0000-0000-7000-8000-0000000000f0',
    roomId: ROOM,
    ...overrides,
  };
}

describe('SenderKeySession.ensureIdentity', () => {
  test('creates both pairs and publishes both public keys once', async () => {
    const store = new InMemoryKeyStore();
    const session = new SenderKeySession(store);
    const published: PublishedKeys[] = [];
    const publish = async (keys: PublishedKeys): Promise<void> => {
      published.push(keys);
    };

    await session.ensureIdentity(publish);
    await session.ensureIdentity(publish);

    expect(published).toHaveLength(1);
    const [keys] = published;
    expect(Uint8Array.fromBase64(keys?.publicKey ?? '')).toHaveLength(32);
    expect(Uint8Array.fromBase64(keys?.signingPublicKey ?? '')).toHaveLength(32);
    const identity = await store.getIdentity();
    expect(identity !== null && hasSigningKeys(identity)).toBe(true);
    if (identity !== null && hasSigningKeys(identity)) {
      expect(identity.signingPrivateKey.extractable).toBe(false);
      expect(identity.signingPrivateKey.algorithm.name).toBe('Ed25519');
      expect(await base64Of(identity.publicKey)).toBe(keys?.publicKey ?? '');
      expect(await base64Of(identity.signingPublicKey)).toBe(keys?.signingPublicKey ?? '');
    }
  });

  test('an identity from before version 3 keeps its X25519 pair, gets a signing pair and republishes both keys', async () => {
    const legacy = await generateIdentityKeyPair();
    const store = new InMemoryKeyStore(legacy);
    const session = new SenderKeySession(store);
    const published: PublishedKeys[] = [];
    const publish = async (keys: PublishedKeys): Promise<void> => {
      published.push(keys);
    };

    await session.ensureIdentity(publish);
    await session.ensureIdentity(publish);

    expect(published).toHaveLength(1);
    expect(published[0]?.publicKey).toBe(await base64Of(legacy.publicKey));
    expect(Uint8Array.fromBase64(published[0]?.signingPublicKey ?? '')).toHaveLength(32);
    const identity = await store.getIdentity();
    expect(identity?.privateKey).toBe(legacy.privateKey);
    expect(identity?.publicKey).toBe(legacy.publicKey);
    expect(identity !== null && hasSigningKeys(identity)).toBe(true);
  });

  test('an identity from before version 3 keeps no signing pair whose publication failed', async () => {
    const legacy = await generateIdentityKeyPair();
    const store = new InMemoryKeyStore(legacy);
    const session = new SenderKeySession(store);

    const outcome = await session
      .ensureIdentity(async () => {
        throw new Error('offline');
      })
      .then(
        () => 'resolved',
        () => 'rejected',
      );

    expect(outcome).toBe('rejected');
    expect(await store.getIdentity()).toBe(legacy);
  });

  test('does not keep an identity whose publication failed', async () => {
    const store = new InMemoryKeyStore();
    const session = new SenderKeySession(store);

    const outcome = await session
      .ensureIdentity(async () => {
        throw new Error('offline');
      })
      .then(
        () => 'resolved',
        () => 'rejected',
      );

    expect(outcome).toBe('rejected');
    expect(await store.getIdentity()).toBeNull();
  });
});

describe('SenderKeySession.prepareEpoch', () => {
  test('returns one envelope per member, including self, and nothing the second time', async () => {
    const alice = await member(ALICE);
    const bob = await member(BOB);
    const epoch = { keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE };

    const first = await alice.session.prepareEpoch(epoch);
    const second = await alice.session.prepareEpoch(epoch);

    expect(first.map((envelope) => envelope.recipientId).toSorted((a, b) => a - b)).toEqual([ALICE, BOB]);
    expect(first.every((envelope) => envelope.roomId === ROOM && envelope.keyEpoch === 1)).toBe(true);
    expect(second).toEqual([]);
  });

  test('a new epoch uses a different chain key', async () => {
    const alice = await member(ALICE);
    const bob = await member(BOB);
    const identity = await bob.store.getIdentity();
    const prepared = await alice.session.prepareEpoch({
      keyEpoch: 1,
      members: roster(alice, bob),
      roomId: ROOM,
      selfId: ALICE,
    });
    const epochOne = prepared.find((envelope) => envelope.recipientId === BOB);
    await alice.session.prepareEpoch({ keyEpoch: 2, members: roster(alice, bob), roomId: ROOM, selfId: ALICE });
    const frame = await alice.session.encrypt({
      idempotencyKey: 'k-2',
      keyEpoch: 2,
      roomId: ROOM,
      selfId: ALICE,
      text: 'after rotation',
    });

    expect(identity).not.toBeNull();
    expect(epochOne).toBeDefined();
    if (identity === null || epochOne === undefined) {
      return;
    }
    const aliceIdentity = await signingIdentityOf(alice);
    const oldKey = await unwrapChainKey(
      epochOne,
      identity,
      {
        keyEpoch: 1,
        recipientId: BOB,
        roomId: ROOM,
        senderId: ALICE,
      },
      aliceIdentity.signingPublicKey,
    );
    expect(oldKey).not.toBeNull();
    if (oldKey !== null) {
      const binding = { ...frame, idempotencyKey: 'k-2', roomId: ROOM, senderId: ALICE };
      expect(await decryptMessage(oldKey, binding, frame)).toBeNull();
    }
  });
});

describe('SenderKeySession.encrypt', () => {
  test('never reuses a chain index, across calls, concurrent calls and new sessions', async () => {
    const alice = await member(ALICE);
    await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice), roomId: ROOM, selfId: ALICE });
    const send = async (session: SenderKeySession, key: string): Promise<number> => {
      const frame = await session.encrypt({ idempotencyKey: key, keyEpoch: 1, roomId: ROOM, selfId: ALICE, text: 'x' });
      return frame.chainIndex;
    };

    const first = await send(alice.session, 'a');
    const second = await send(alice.session, 'b');
    const concurrent = await Promise.all(['c', 'd', 'e'].map(async (key) => send(alice.session, key)));
    const afterReload = await send(new SenderKeySession(alice.store), 'f');

    const indexes = [first, second, ...concurrent, afterReload];
    expect(new Set(indexes).size).toBe(indexes.length);
    expect(indexes.toSorted((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test('refuses to encrypt before the epoch has an own chain key', async () => {
    const alice = await member(ALICE);

    const outcome = await alice.session
      .encrypt({ idempotencyKey: 'k', keyEpoch: 1, roomId: ROOM, selfId: ALICE, text: 'x' })
      .then(
        () => 'resolved',
        () => 'rejected',
      );

    expect(outcome).toBe('rejected');
  });
});

describe('SenderKeySession.decrypt', () => {
  test('a member decrypts a message with the envelope the sender uploaded', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    await pinRoster(alice, bob);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );

    const frame = await alice.session.encrypt({
      idempotencyKey: 'k-1',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'hola Bob',
    });
    const frame2 = await alice.session.encrypt({
      idempotencyKey: 'k-2',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'segundo mensaje',
    });
    const message = view(frame, { idempotencyKey: 'k-1', senderId: ALICE });
    const message2 = view(frame2, { idempotencyKey: 'k-2', senderId: ALICE });

    expect(await bob.session.decrypt(message, server.loaderFor(BOB), BOB)).toEqual({
      kind: 'ok',
      text: 'hola Bob',
    });
    let envelopeLoads = 0;
    expect(
      await bob.session.decrypt(
        message2,
        async () => {
          envelopeLoads += 1;
          return null;
        },
        BOB,
      ),
    ).toEqual({ kind: 'ok', text: 'segundo mensaje' });
    expect(envelopeLoads).toBe(0);
    // Re-decrypting an already-consumed index is refused under the per-message ratchet (F-02).
    expect(await bob.session.decrypt(message, server.loaderFor(BOB), BOB)).toEqual({
      kind: 'undecryptable',
    });
  });

  test('the sender reads its own messages after a reload through its self envelope without caching it', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice), roomId: ROOM, selfId: ALICE }),
    );
    const frame = await alice.session.encrypt({
      idempotencyKey: 'k',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'mine',
    });
    const reloaded = new InMemoryKeyStore();
    const identity = await alice.store.getIdentity();
    if (identity !== null) {
      await reloaded.saveIdentity(identity);
    }

    const plain = await new SenderKeySession(reloaded).decrypt(
      view(frame, { idempotencyKey: 'k', senderId: ALICE }),
      server.loaderFor(ALICE),
      ALICE,
    );

    expect(plain).toEqual({ kind: 'ok', text: 'mine' });
    expect(await reloaded.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBeNull();
  });

  test('a forged self-envelope reports conflict and never replaces the cached own chain key (F-01)', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    await pinRoster(alice, bob);
    const aliceIdentity = await signingIdentityOf(alice);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );

    const forgedChain = await createChainKey();
    const forgedEnvelope: SenderKeyEnvelopeView = {
      ...(await wrapChainKey(
        forgedChain.raw,
        Uint8Array.fromBase64(alice.publicKeyBase64),
        {
          keyEpoch: 1,
          recipientId: ALICE,
          roomId: ROOM,
          senderId: ALICE,
        },
        aliceIdentity.signingPrivateKey,
      )),
      keyEpoch: 1,
      recipientId: ALICE,
      roomId: ROOM,
      senderId: ALICE,
    };
    const forgedBinding = {
      chainIndex: 0,
      idempotencyKey: 'forged-1',
      keyEpoch: 1,
      roomId: ROOM,
      senderId: ALICE,
    };
    const forgedPayload = await encryptMessage(forgedChain.key, forgedBinding, 'evil');
    const forgedSignature = await signMessagePayload(forgedBinding, forgedPayload, aliceIdentity.signingPrivateKey);
    const forgedMessage = view(
      { ...forgedPayload, chainIndex: 0, keyEpoch: 1, signature: forgedSignature },
      { idempotencyKey: 'forged-1', senderId: ALICE },
    );

    expect(await alice.session.decrypt(forgedMessage, async () => forgedEnvelope, ALICE)).toEqual({
      keyEpoch: 1,
      kind: 'key-conflict',
      roomId: ROOM,
      senderId: ALICE,
    });

    const nextFrame = await alice.session.encrypt({
      idempotencyKey: 'legit-after-attack',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'still protected',
    });
    const nextMessage = view(nextFrame, { idempotencyKey: 'legit-after-attack', senderId: ALICE });
    expect(await bob.session.decrypt(nextMessage, server.loaderFor(BOB), BOB)).toEqual({
      kind: 'ok',
      text: 'still protected',
    });
    expect(
      await decryptMessage(
        forgedChain.key,
        {
          chainIndex: nextFrame.chainIndex,
          idempotencyKey: 'legit-after-attack',
          keyEpoch: 1,
          roomId: ROOM,
          senderId: ALICE,
        },
        nextFrame,
      ),
    ).toBeNull();
  });

  test('a forged key cached first reports conflict when the genuine envelope arrives, without replacing cache (F-01)', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    await pinRoster(alice, bob);
    const aliceIdentity = await signingIdentityOf(alice);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );
    const genuineFrame = await alice.session.encrypt({
      idempotencyKey: 'genuine-1',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'real message',
    });
    const genuineMessage = view(genuineFrame, { idempotencyKey: 'genuine-1', senderId: ALICE });

    const forgedChain = await createChainKey();
    const forgedEnvelope: SenderKeyEnvelopeView = {
      ...(await wrapChainKey(
        forgedChain.raw,
        Uint8Array.fromBase64(bob.publicKeyBase64),
        {
          keyEpoch: 1,
          recipientId: BOB,
          roomId: ROOM,
          senderId: ALICE,
        },
        aliceIdentity.signingPrivateKey,
      )),
      keyEpoch: 1,
      recipientId: BOB,
      roomId: ROOM,
      senderId: ALICE,
    };
    const forgedBinding = {
      chainIndex: 0,
      idempotencyKey: 'forged-first',
      keyEpoch: 1,
      roomId: ROOM,
      senderId: ALICE,
    };
    const forgedPayload = await encryptMessage(forgedChain.key, forgedBinding, 'spoofed');
    const forgedSignature = await signMessagePayload(forgedBinding, forgedPayload, aliceIdentity.signingPrivateKey);
    const forgedMessage = view(
      { ...forgedPayload, chainIndex: 0, keyEpoch: 1, signature: forgedSignature },
      { idempotencyKey: 'forged-first', senderId: ALICE },
    );

    expect(await bob.session.decrypt(forgedMessage, async () => forgedEnvelope, BOB)).toEqual({
      kind: 'ok',
      text: 'spoofed',
    });
    const cachedBefore = await bob.store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE });

    expect(await bob.session.decrypt(genuineMessage, server.loaderFor(BOB), BOB)).toEqual({
      keyEpoch: 1,
      kind: 'key-conflict',
      roomId: ROOM,
      senderId: ALICE,
    });
    expect(await bob.store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBe(cachedBefore);

    await bob.session.resetSenderChainKey({ keyEpoch: 1, roomId: ROOM, selfId: BOB, senderId: ALICE });
    expect(await bob.session.decrypt(genuineMessage, server.loaderFor(BOB), BOB)).toEqual({
      kind: 'ok',
      text: 'real message',
    });

    const ownBefore = await alice.store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE });
    await alice.session.resetSenderChainKey({ keyEpoch: 1, roomId: ROOM, selfId: ALICE, senderId: ALICE });
    expect(await alice.store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBe(ownBefore);
  });

  test('two concurrent decrypt calls with different envelopes report key-conflict for the loser (F-01)', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    await pinRoster(alice, bob);
    const aliceIdentity = await signingIdentityOf(alice);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );
    const genuineFrame = await alice.session.encrypt({
      idempotencyKey: 'conc-genuine',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'genuine',
    });
    const genuineMessage = view(genuineFrame, { idempotencyKey: 'conc-genuine', senderId: ALICE });

    const forgedChain = await createChainKey();
    const forgedEnvelope: SenderKeyEnvelopeView = {
      ...(await wrapChainKey(
        forgedChain.raw,
        Uint8Array.fromBase64(bob.publicKeyBase64),
        {
          keyEpoch: 1,
          recipientId: BOB,
          roomId: ROOM,
          senderId: ALICE,
        },
        aliceIdentity.signingPrivateKey,
      )),
      keyEpoch: 1,
      recipientId: BOB,
      roomId: ROOM,
      senderId: ALICE,
    };
    const forgedBinding = {
      chainIndex: 0,
      idempotencyKey: 'conc-forged',
      keyEpoch: 1,
      roomId: ROOM,
      senderId: ALICE,
    };
    const forgedPayload = await encryptMessage(forgedChain.key, forgedBinding, 'forged');
    const forgedSignature = await signMessagePayload(forgedBinding, forgedPayload, aliceIdentity.signingPrivateKey);
    const forgedMessage = view(
      { ...forgedPayload, chainIndex: 0, keyEpoch: 1, signature: forgedSignature },
      { idempotencyKey: 'conc-forged', senderId: ALICE },
    );

    const outcomes = await Promise.all([
      bob.session.decrypt(genuineMessage, server.loaderFor(BOB), BOB),
      bob.session.decrypt(forgedMessage, async () => forgedEnvelope, BOB),
    ]);

    expect(outcomes.map((outcome) => outcome.kind).toSorted()).toEqual(['key-conflict', 'ok']);
  });

  test('a failed decrypt never saves or overwrites a cached chain key for another sender (F-01)', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    const carol = await member(3);
    await pinRoster(alice, bob, carol);
    const aliceIdentity = await signingIdentityOf(alice);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );
    const frame = await alice.session.encrypt({
      idempotencyKey: 'k-1',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'hola Bob',
    });
    const message = view(frame, { idempotencyKey: 'k-1', senderId: ALICE });

    expect(await bob.session.decrypt(message, server.loaderFor(BOB), BOB)).toEqual({
      kind: 'ok',
      text: 'hola Bob',
    });
    const cachedBefore = await bob.store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE });

    const forgedChain = await createChainKey();
    const forgedEnvelopeForBob: SenderKeyEnvelopeView = {
      ...(await wrapChainKey(
        forgedChain.raw,
        Uint8Array.fromBase64(bob.publicKeyBase64),
        {
          keyEpoch: 1,
          recipientId: BOB,
          roomId: ROOM,
          senderId: ALICE,
        },
        aliceIdentity.signingPrivateKey,
      )),
      keyEpoch: 1,
      recipientId: BOB,
      roomId: ROOM,
      senderId: ALICE,
    };
    const forgedBinding = {
      chainIndex: 0,
      idempotencyKey: 'forged-bob',
      keyEpoch: 1,
      roomId: ROOM,
      senderId: ALICE,
    };
    const forgedPayload = await encryptMessage(forgedChain.key, forgedBinding, 'spoofed');
    const forgedSignature = await signMessagePayload(forgedBinding, forgedPayload, aliceIdentity.signingPrivateKey);
    const forgedMessage = view(
      { ...forgedPayload, chainIndex: 0, keyEpoch: 1, signature: forgedSignature },
      { idempotencyKey: 'forged-bob', senderId: ALICE },
    );
    expect(await bob.session.decrypt(forgedMessage, async () => forgedEnvelopeForBob, BOB)).toEqual({
      keyEpoch: 1,
      kind: 'key-conflict',
      roomId: ROOM,
      senderId: ALICE,
    });
    expect(await bob.store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBe(cachedBefore);
    const frame2 = await alice.session.encrypt({
      idempotencyKey: 'k-2',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'still working',
    });
    expect(
      await bob.session.decrypt(view(frame2, { idempotencyKey: 'k-2', senderId: ALICE }), async () => null, BOB),
    ).toEqual({
      kind: 'ok',
      text: 'still working',
    });

    const forgedEnvelopeForCarol: SenderKeyEnvelopeView = {
      ...(await wrapChainKey(
        forgedChain.raw,
        Uint8Array.fromBase64(carol.publicKeyBase64),
        {
          keyEpoch: 1,
          recipientId: 3,
          roomId: ROOM,
          senderId: ALICE,
        },
        aliceIdentity.signingPrivateKey,
      )),
      keyEpoch: 1,
      recipientId: 3,
      roomId: ROOM,
      senderId: ALICE,
    };
    expect(await carol.session.decrypt(message, async () => forgedEnvelopeForCarol, 3)).toEqual({
      kind: 'undecryptable',
    });
    expect(await carol.store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBeNull();
  });

  test('rejects an unsigned or impostor-signed envelope without caching its chain key (F-01 S2)', async () => {
    const alice = await member(ALICE);
    const bob = await member(BOB);
    await pinRoster(alice, bob);
    const impostor = await generateSigningKeyPair();
    const forgedChain = await createChainKey();
    const impostorEnvelope: SenderKeyEnvelopeView = {
      ...(await wrapChainKey(
        forgedChain.raw,
        Uint8Array.fromBase64(bob.publicKeyBase64),
        { keyEpoch: 1, recipientId: BOB, roomId: ROOM, senderId: ALICE },
        impostor.privateKey,
      )),
      keyEpoch: 1,
      recipientId: BOB,
      roomId: ROOM,
      senderId: ALICE,
    };
    const forgedBinding = {
      chainIndex: 0,
      idempotencyKey: 'impostor-env',
      keyEpoch: 1,
      roomId: ROOM,
      senderId: ALICE,
    };
    const forgedPayload = await encryptMessage(forgedChain.key, forgedBinding, 'forged by server');
    const impostorSig = await signMessagePayload(forgedBinding, forgedPayload, impostor.privateKey);
    const forgedMessage = view(
      { ...forgedPayload, chainIndex: 0, keyEpoch: 1, signature: impostorSig },
      { idempotencyKey: 'impostor-env', senderId: ALICE },
    );

    expect(await bob.session.decrypt(forgedMessage, async () => impostorEnvelope, BOB)).toEqual({
      kind: 'undecryptable',
    });
    expect(await bob.session.decrypt(forgedMessage, async () => ({ ...impostorEnvelope, signature: '' }), BOB)).toEqual(
      { kind: 'undecryptable' },
    );
    expect(await bob.store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBeNull();
  });

  test('rejects a message with missing, tampered, or impostor signature even with a valid chain key (F-01 S3)', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    const impostor = await generateSigningKeyPair();
    await pinRoster(alice, bob);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );
    const frame = await alice.session.encrypt({
      idempotencyKey: 'signed-1',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'authentic',
    });
    const authentic = view(frame, { idempotencyKey: 'signed-1', senderId: ALICE });
    expect(await bob.session.decrypt(authentic, server.loaderFor(BOB), BOB)).toEqual({
      kind: 'ok',
      text: 'authentic',
    });

    const impostorSig = await signMessagePayload(
      { chainIndex: frame.chainIndex, idempotencyKey: 'signed-1', keyEpoch: 1, roomId: ROOM, senderId: ALICE },
      frame,
      impostor.privateKey,
    );
    expect(await bob.session.decrypt({ ...authentic, signature: '' }, server.loaderFor(BOB), BOB)).toEqual({
      kind: 'undecryptable',
    });
    expect(await bob.session.decrypt({ ...authentic, signature: impostorSig }, server.loaderFor(BOB), BOB)).toEqual({
      kind: 'undecryptable',
    });
  });

  test('out-of-order delivery decrypts via skipped keys, deletes them on use, and enforces the cap (F-02 S4, S5)', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    await pinRoster(alice, bob);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );
    const f0 = await alice.session.encrypt({
      idempotencyKey: 'o-0',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'zero',
    });
    const f1 = await alice.session.encrypt({
      idempotencyKey: 'o-1',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'one',
    });
    const f2 = await alice.session.encrypt({
      idempotencyKey: 'o-2',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'two',
    });
    const m0 = view(f0, { idempotencyKey: 'o-0', senderId: ALICE });
    const m1 = view(f1, { idempotencyKey: 'o-1', senderId: ALICE });
    const m2 = view(f2, { idempotencyKey: 'o-2', senderId: ALICE });

    // Deliver out of order: 2, then 0, then 1.
    expect(await bob.session.decrypt(m2, server.loaderFor(BOB), BOB)).toEqual({ kind: 'ok', text: 'two' });
    expect(await bob.store.countSkippedMessageKeys({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBe(2);
    expect(await bob.session.decrypt(m0, async () => null, BOB)).toEqual({ kind: 'ok', text: 'zero' });
    expect(await bob.store.countSkippedMessageKeys({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBe(1);
    expect(await bob.session.decrypt(m1, async () => null, BOB)).toEqual({ kind: 'ok', text: 'one' });
    expect(await bob.store.countSkippedMessageKeys({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBe(0);

    // Replaying any consumed message (0, 1, or 2) fails closed.
    expect(await bob.session.decrypt(m0, server.loaderFor(BOB), BOB)).toEqual({ kind: 'undecryptable' });
    expect(await bob.session.decrypt(m1, server.loaderFor(BOB), BOB)).toEqual({ kind: 'undecryptable' });
    expect(await bob.session.decrypt(m2, server.loaderFor(BOB), BOB)).toEqual({ kind: 'undecryptable' });

    // A message past the 2048-step advance cap with a VALID signature is refused without advancing state (F-21).
    const aliceIdentity = await signingIdentityOf(alice);
    const stateBeforeCap = await bob.store.getChainState({ keyEpoch: 1, roomId: ROOM, senderId: ALICE });
    const pastCapBinding = {
      chainIndex: 2500,
      idempotencyKey: 'past-cap',
      keyEpoch: 1,
      roomId: ROOM,
      senderId: ALICE,
    };
    const pastCapSig = await signMessagePayload(pastCapBinding, f2, aliceIdentity.signingPrivateKey);
    const pastCap = view(
      { ...f2, chainIndex: 2500, keyEpoch: 1, signature: pastCapSig },
      { idempotencyKey: 'past-cap', senderId: ALICE },
    );
    expect(await bob.session.decrypt(pastCap, server.loaderFor(BOB), BOB)).toEqual({ kind: 'undecryptable' });
    expect(await bob.store.getChainState({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toEqual(stateBeforeCap);
  });

  test('skipped-key eviction keeps live messages working past 256 skipped keys (F-21)', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    await pinRoster(alice, bob);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );
    const frames: MessageView[] = [];
    for (let i = 0; i <= 261; i += 1) {
      // Sequential encrypts build ratchet steps 0..261.
      // eslint-disable-next-line no-await-in-loop
      const frame = await alice.session.encrypt({
        idempotencyKey: `gap-${i}`,
        keyEpoch: 1,
        roomId: ROOM,
        selfId: ALICE,
        text: `msg-${i}`,
      });
      frames.push(view(frame, { idempotencyKey: `gap-${i}`, senderId: ALICE }));
    }

    // QA probe: Bob decrypts 0, 256, 258, then 260 and 261 must still succeed (oldest skipped keys evicted).
    for (const index of [0, 256, 258, 260, 261]) {
      const target = frames[index];
      if (!target) {
        throw new Error(`Missing frame ${index}`);
      }
      // eslint-disable-next-line no-await-in-loop
      expect(await bob.session.decrypt(target, server.loaderFor(BOB), BOB)).toEqual({
        kind: 'ok',
        text: `msg-${index}`,
      });
    }
    expect(await bob.store.countSkippedMessageKeys({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBeLessThanOrEqual(
      256,
    );
    // Eviction drops oldest skipped keys (index 1) while retaining newest (index 259).
    const oldestSkipped = frames[1];
    const newestSkipped = frames[259];
    if (!oldestSkipped || !newestSkipped) {
      throw new Error('Missing frames 1 or 259');
    }
    expect(await bob.session.decrypt(oldestSkipped, server.loaderFor(BOB), BOB)).toEqual({ kind: 'undecryptable' });
    expect(await bob.session.decrypt(newestSkipped, async () => null, BOB)).toEqual({ kind: 'ok', text: 'msg-259' });
  });

  test('another room member holding the chain key cannot forge Alice at a fresh index (F-01 S3 mutation)', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    const carol = await member(3);
    await pinRoster(alice, bob, carol);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({
        keyEpoch: 1,
        members: roster(alice, bob, carol),
        roomId: ROOM,
        selfId: ALICE,
      }),
    );

    const f0 = await alice.session.encrypt({
      idempotencyKey: 'real-0',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'real zero',
    });
    const m0 = view(f0, { idempotencyKey: 'real-0', senderId: ALICE });
    expect(await bob.session.decrypt(m0, server.loaderFor(BOB), BOB)).toEqual({ kind: 'ok', text: 'real zero' });
    expect(await carol.session.decrypt(m0, server.loaderFor(3), 3)).toEqual({ kind: 'ok', text: 'real zero' });

    // Carol holds Alice's ratcheted chain key at step 1 and encrypts a valid ciphertext claiming senderId = ALICE,
    // signed with Carol's own Ed25519 key. Bob must reject it.
    const carolAliceState = await carol.store.getChainState({ keyEpoch: 1, roomId: ROOM, senderId: ALICE });
    const carolIdentity = await signingIdentityOf(carol);
    if (!carolAliceState) {
      throw new Error('Expected Carol to hold Alice chain state');
    }
    const forgedBinding = {
      chainIndex: 1,
      idempotencyKey: 'carol-impersonation',
      keyEpoch: 1,
      roomId: ROOM,
      senderId: ALICE,
    };
    const forgedPayload = await encryptMessage(carolAliceState.chainKey, forgedBinding, 'impersonated');
    const carolSig = await signMessagePayload(forgedBinding, forgedPayload, carolIdentity.signingPrivateKey);
    const forgedMsg = view(
      { ...forgedPayload, chainIndex: 1, keyEpoch: 1, signature: carolSig },
      { idempotencyKey: 'carol-impersonation', senderId: ALICE },
    );

    expect(await bob.session.decrypt(forgedMsg, server.loaderFor(BOB), BOB)).toEqual({ kind: 'undecryptable' });
  });

  test('send and receive acquire cross-tab locks and two tabs never rewind receive state (F-23)', async () => {
    const lockNames: string[] = [];
    const locks = {
      request: async <T>(name: string, _options: { readonly mode: string }, callback: () => Promise<T>): Promise<T> => {
        lockNames.push(name);
        return callback();
      },
    };
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    await pinRoster(alice, bob);
    const aliceLocked = new SenderKeySession(alice.store, locks);
    const bobTab1 = new SenderKeySession(bob.store, locks);
    const bobTab2 = new SenderKeySession(bob.store, locks);

    server.upload(
      ALICE,
      await aliceLocked.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );
    const f0 = await aliceLocked.encrypt({
      idempotencyKey: 'lock-0',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'hello',
    });
    const m0 = view(f0, { idempotencyKey: 'lock-0', senderId: ALICE });

    const outcomes = await Promise.all([
      bobTab1.decrypt(m0, server.loaderFor(BOB), BOB),
      bobTab2.decrypt(m0, server.loaderFor(BOB), BOB),
    ]);
    expect(outcomes.map((o) => o.kind).toSorted()).toEqual(['ok', 'undecryptable']);
    expect(lockNames).toContain(`chat-rsa.send.${ROOM}.1`);
    expect(lockNames).toContain(`chat-rsa.recv.${ROOM}.1.${ALICE}`);
    const finalState = await bob.store.getChainState({ keyEpoch: 1, roomId: ROOM, senderId: ALICE });
    expect(finalState?.index).toBe(1);
  });

  test('legacy chain record without envelopeSignature returns undecryptable, not false key-conflict, on replay (F-24)', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    await pinRoster(alice, bob);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );
    const f0 = await alice.session.encrypt({
      idempotencyKey: 'leg-0',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'legacy',
    });
    const m0 = view(f0, { idempotencyKey: 'leg-0', senderId: ALICE });
    expect(await bob.session.decrypt(m0, server.loaderFor(BOB), BOB)).toEqual({ kind: 'ok', text: 'legacy' });

    const state = await bob.store.getChainState({ keyEpoch: 1, roomId: ROOM, senderId: ALICE });
    if (!state) {
      throw new Error('Expected chain state');
    }
    await bob.store.saveChainState(
      { keyEpoch: 1, roomId: ROOM, senderId: ALICE },
      { ...state, envelopeSignature: null },
    );
    expect(await bob.session.decrypt(m0, server.loaderFor(BOB), BOB)).toEqual({ kind: 'undecryptable' });
  });

  test('resetSenderChainKey acquires the same receive lock as decryptPeer (F-26)', async () => {
    const lockNames: string[] = [];
    const locks = {
      request: async <T>(name: string, _options: { readonly mode: string }, callback: () => Promise<T>): Promise<T> => {
        lockNames.push(name);
        return callback();
      },
    };
    const bob = await member(BOB);
    const lockedBob = new SenderKeySession(bob.store, locks);

    await lockedBob.resetSenderChainKey({ keyEpoch: 1, roomId: ROOM, selfId: BOB, senderId: ALICE });
    expect(lockNames).toEqual([`chat-rsa.recv.${ROOM}.1.${ALICE}`]);
  });

  test('ratchet steps hold the room lock shared and deleting or pruning keys holds it exclusive across tabs (F-28)', async () => {
    const requests: string[] = [];
    const locks = {
      request: async <T>(name: string, options: { readonly mode: string }, callback: () => Promise<T>): Promise<T> => {
        if (name.startsWith('chat-rsa.room.')) {
          requests.push(`${name}:${options.mode}`);
        }
        return callback();
      },
    };
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    await pinRoster(alice, bob);
    const lockedAlice = new SenderKeySession(alice.store, locks);
    const lockedBob = new SenderKeySession(bob.store, locks);
    server.upload(
      ALICE,
      await lockedAlice.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );
    const fields = await lockedAlice.encrypt({
      idempotencyKey: 'modes-0',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'hi',
    });
    expect(
      await lockedBob.decrypt(view(fields, { idempotencyKey: 'modes-0', senderId: ALICE }), server.loaderFor(BOB), BOB),
    ).toEqual({ kind: 'ok', text: 'hi' });
    await lockedBob.pruneEpochKeys(ROOM, 2);
    await lockedBob.deleteRoomKeys(ROOM);

    const room = `chat-rsa.room.${ROOM}`;
    expect(requests).toEqual([
      `${room}:shared`,
      `${room}:shared`,
      `${room}:shared`,
      `${room}:exclusive`,
      `${room}:exclusive`,
    ]);
  });

  class HeldStore extends InMemoryKeyStore {
    hold: null | { readonly reached: (value: boolean) => void; readonly released: Promise<boolean> } = null;

    override async saveReceiveChainStep(...args: Parameters<InMemoryKeyStore['saveReceiveChainStep']>): Promise<void> {
      const { hold } = this;
      if (hold !== null) {
        this.hold = null;
        hold.reached(true);
        await hold.released;
      }
      return super.saveReceiveChainStep(...args);
    }
  }

  for (const operation of ['deleteRoomKeys', 'pruneEpochKeys'] as const) {
    test(`${operation} during an in-flight decrypt never lets the decrypt write the keys back (F-28)`, async () => {
      const server = new FakeServer();
      const store = new HeldStore();
      const alice = await member(ALICE);
      const bob = await member(BOB, store);
      await pinRoster(alice, bob);
      server.upload(
        ALICE,
        await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
      );
      const first = await alice.session.encrypt({
        idempotencyKey: 'f28-0',
        keyEpoch: 1,
        roomId: ROOM,
        selfId: ALICE,
        text: 'first',
      });
      await alice.session.encrypt({
        idempotencyKey: 'f28-1',
        keyEpoch: 1,
        roomId: ROOM,
        selfId: ALICE,
        text: 'skipped',
      });
      const third = await alice.session.encrypt({
        idempotencyKey: 'f28-2',
        keyEpoch: 1,
        roomId: ROOM,
        selfId: ALICE,
        text: 'third',
      });
      const loader = server.loaderFor(BOB);
      expect(await bob.session.decrypt(view(first, { idempotencyKey: 'f28-0', senderId: ALICE }), loader, BOB)).toEqual(
        {
          kind: 'ok',
          text: 'first',
        },
      );

      const reached = Promise.withResolvers<boolean>();
      const released = Promise.withResolvers<boolean>();
      store.hold = { reached: reached.resolve, released: released.promise };
      const inFlight = bob.session.decrypt(view(third, { idempotencyKey: 'f28-2', senderId: ALICE }), loader, BOB);
      await reached.promise;
      const removal =
        operation === 'deleteRoomKeys' ? bob.session.deleteRoomKeys(ROOM) : bob.session.pruneEpochKeys(ROOM, 2);
      await Bun.sleep(10);
      released.resolve(true);
      await Promise.all([inFlight, removal]);

      expect(await store.getChainState({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBeNull();
      expect(
        await store.getSkippedMessageKey({ chainIndex: 1, keyEpoch: 1, roomId: ROOM, senderId: ALICE }),
      ).toBeNull();
    });
  }

  test('a decrypt that starts while deleteRoomKeys runs waits for it to finish (F-28)', async () => {
    class SlowDeleteStore extends InMemoryKeyStore {
      readonly events: string[] = [];
      hold: null | { readonly reached: (value: boolean) => void; readonly released: Promise<boolean> } = null;

      override async deleteRoomKeys(roomId: string): Promise<void> {
        const { hold } = this;
        if (hold !== null) {
          this.hold = null;
          hold.reached(true);
          await hold.released;
        }
        await super.deleteRoomKeys(roomId);
        this.events.push('deleted');
      }

      override async saveReceiveChainStep(
        ...args: Parameters<InMemoryKeyStore['saveReceiveChainStep']>
      ): Promise<void> {
        this.events.push('saved');
        return super.saveReceiveChainStep(...args);
      }
    }
    const server = new FakeServer();
    const store = new SlowDeleteStore();
    const alice = await member(ALICE);
    const bob = await member(BOB, store);
    await pinRoster(alice, bob);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );
    const fields = await alice.session.encrypt({
      idempotencyKey: 'f28-late',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'late',
    });

    const reached = Promise.withResolvers<boolean>();
    const released = Promise.withResolvers<boolean>();
    store.hold = { reached: reached.resolve, released: released.promise };
    const removal = bob.session.deleteRoomKeys(ROOM);
    await reached.promise;
    const decrypting = bob.session.decrypt(
      view(fields, { idempotencyKey: 'f28-late', senderId: ALICE }),
      server.loaderFor(BOB),
      BOB,
    );
    await Bun.sleep(10);
    released.resolve(true);
    await removal;

    expect(await decrypting).toEqual({ kind: 'ok', text: 'late' });
    expect(store.events).toEqual(['deleted', 'saved']);
  });

  test('verifyIdentityKeys flags a pinned peer downgraded to null signingPublicKey and prepareEpoch refuses null signing keys (F-27)', async () => {
    const alice = await member(ALICE);
    const bob = await member(BOB);
    await pinRoster(alice, bob);

    // Server strips Bob's signingPublicKey to null (or swaps his X25519 key while leaving signingPublicKey null).
    const downgraded = await alice.session.verifyIdentityKeys({
      members: [entryOf(alice), { publicKeyBase64: bob.publicKeyBase64, signingPublicKeyBase64: null, userId: BOB }],
      selfId: ALICE,
    });
    expect(downgraded.changed).toEqual([BOB]);

    const refused = await alice.session
      .prepareEpoch({
        keyEpoch: 1,
        members: [entryOf(alice), { publicKeyBase64: bob.publicKeyBase64, signingPublicKeyBase64: null, userId: BOB }],
        roomId: ROOM,
        selfId: ALICE,
      })
      .then(
        () => 'resolved',
        () => 'rejected',
      );
    expect(refused).toBe('rejected');
  });

  test('returns undecryptable, without throwing, when no key is available or the message was tampered', async () => {
    const server = new FakeServer();
    const alice = await member(ALICE);
    const bob = await member(BOB);
    const carol = await member(3);
    server.upload(
      ALICE,
      await alice.session.prepareEpoch({ keyEpoch: 1, members: roster(alice, bob), roomId: ROOM, selfId: ALICE }),
    );
    const frame = await alice.session.encrypt({
      idempotencyKey: 'k',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'x',
    });
    const message = view(frame, { idempotencyKey: 'k', senderId: ALICE });

    expect(await carol.session.decrypt(message, server.loaderFor(3), 3)).toEqual({ kind: 'undecryptable' });
    expect(await carol.session.decrypt(message, server.loaderFor(BOB), 3)).toEqual({ kind: 'undecryptable' });
    expect(await bob.session.decrypt({ ...message, chainIndex: 9 }, server.loaderFor(BOB), BOB)).toEqual({
      kind: 'undecryptable',
    });
    expect(
      await bob.session.decrypt(
        { ...message, roomId: '019a0000-0000-7000-8000-000000000002' },
        server.loaderFor(BOB),
        BOB,
      ),
    ).toEqual({ kind: 'undecryptable' });
    expect(await bob.session.decrypt({ ...message, ciphertext: '%%%' }, server.loaderFor(BOB), BOB)).toEqual({
      kind: 'undecryptable',
    });
    expect(
      await carol.session.decrypt(
        message,
        async () => {
          throw new Error('network down');
        },
        3,
      ),
    ).toEqual({ kind: 'undecryptable' });
  });
});

/** A roster entry for another member: its X25519 key and, by default, a signing key named after it. */
function other(
  userId: number,
  publicKeyBase64: string,
  signingPublicKeyBase64: null | string = `sig-${publicKeyBase64}`,
): RosterEntry {
  return { publicKeyBase64, signingPublicKeyBase64, userId };
}

describe('SenderKeySession identity key pinning (S5)', () => {
  test('first sight pins both keys of every other member and reports no change when own keys match local identity', async () => {
    const alice = await member(ALICE);

    expect(
      await alice.session.verifyIdentityKeys({
        members: [entryOf(alice), other(BOB, 'pk2'), other(3, 'pk3')],
        selfId: ALICE,
      }),
    ).toEqual({ changed: [], ownKeyMismatch: false, ownKeyReady: true });

    expect(await alice.store.getPinnedKey(BOB)).toBe('pk2.sig-pk2');
    expect(await alice.store.getPinnedKey(3)).toBe('pk3.sig-pk3');
    expect(await alice.store.getPinnedKey(ALICE)).toBeNull();
  });

  test('the same keys pass and a different key is reported without replacing the pin', async () => {
    const alice = await member(ALICE);
    await alice.session.verifyIdentityKeys({ members: [other(BOB, 'pk2'), other(3, 'pk3')], selfId: ALICE });

    expect(
      await alice.session.verifyIdentityKeys({ members: [other(BOB, 'pk2'), other(3, 'pk3')], selfId: ALICE }),
    ).toEqual({ changed: [], ownKeyMismatch: false, ownKeyReady: true });
    expect(
      await alice.session.verifyIdentityKeys({
        members: [other(BOB, 'evil', 'sig-pk2'), other(3, 'pk3')],
        selfId: ALICE,
      }),
    ).toEqual({ changed: [BOB], ownKeyMismatch: false, ownKeyReady: true });
    expect(await alice.store.getPinnedKey(BOB)).toBe('pk2.sig-pk2');
  });

  test('a changed signing key with the same X25519 key is a changed member (F-01)', async () => {
    const alice = await member(ALICE);
    await alice.session.verifyIdentityKeys({ members: [other(BOB, 'pk2')], selfId: ALICE });

    expect(
      await alice.session.verifyIdentityKeys({ members: [other(BOB, 'pk2', 'forged-signing-key')], selfId: ALICE }),
    ).toEqual({ changed: [BOB], ownKeyMismatch: false, ownKeyReady: true });
    expect(await alice.store.getPinnedKey(BOB)).toBe('pk2.sig-pk2');
  });

  test('a pin from before signing keys upgrades silently when its X25519 key matches, and a different one is a change', async () => {
    const alice = await member(ALICE);
    await alice.store.savePinnedKey(BOB, 'pk2');
    await alice.store.savePinnedKey(3, 'pk3');

    expect(
      await alice.session.verifyIdentityKeys({ members: [other(BOB, 'pk2'), other(3, 'evil3')], selfId: ALICE }),
    ).toEqual({ changed: [3], ownKeyMismatch: false, ownKeyReady: true });
    expect(await alice.store.getPinnedKey(BOB)).toBe('pk2.sig-pk2');
    expect(await alice.store.getPinnedKey(3)).toBe('pk3');
    expect(
      await alice.session.verifyIdentityKeys({ members: [other(BOB, 'pk2', 'other-signing-key')], selfId: ALICE }),
    ).toEqual({ changed: [BOB], ownKeyMismatch: false, ownKeyReady: true });
  });

  test('an unpinned member without a signing key is not pinned, while a pinned member downgraded to null is reported as changed (F-27)', async () => {
    const alice = await member(ALICE);
    await alice.store.savePinnedKey(3, 'pk3.sig-pk3');

    expect(
      await alice.session.verifyIdentityKeys({
        members: [other(BOB, 'pk2', null), other(3, 'pk3', null)],
        selfId: ALICE,
      }),
    ).toEqual({ changed: [3], ownKeyMismatch: false, ownKeyReady: true });
    expect(await alice.store.getPinnedKey(BOB)).toBeNull();
    expect(await alice.store.getPinnedKey(3)).toBe('pk3.sig-pk3');
  });

  test('own key mismatch is reported separately from changed members and missing local identity is not a mismatch (F-10)', async () => {
    const alice = await member(ALICE);
    await alice.store.savePinnedKey(ALICE, 'something else');

    expect(await alice.session.verifyIdentityKeys({ members: [entryOf(alice)], selfId: ALICE })).toEqual({
      changed: [],
      ownKeyMismatch: false,
      ownKeyReady: true,
    });
    expect(await alice.store.getPinnedKey(ALICE)).toBe('something else');

    expect(
      await alice.session.verifyIdentityKeys({
        members: [{ ...entryOf(alice), publicKeyBase64: 'substituted-key' }],
        selfId: ALICE,
      }),
    ).toEqual({ changed: [], ownKeyMismatch: true, ownKeyReady: true });

    expect(
      await new SenderKeySession(new InMemoryKeyStore()).verifyIdentityKeys({
        members: [other(ALICE, 'own')],
        selfId: ALICE,
      }),
    ).toEqual({ changed: [], ownKeyMismatch: false, ownKeyReady: false });
  });

  test('a substituted own signing key is an own key mismatch; an own entry without one is not published yet (F-10)', async () => {
    const alice = await member(ALICE);

    expect(
      await alice.session.verifyIdentityKeys({
        members: [{ ...entryOf(alice), signingPublicKeyBase64: 'substituted-signing-key' }],
        selfId: ALICE,
      }),
    ).toEqual({ changed: [], ownKeyMismatch: true, ownKeyReady: true });
    expect(
      await alice.session.verifyIdentityKeys({
        members: [{ ...entryOf(alice), signingPublicKeyBase64: null }],
        selfId: ALICE,
      }),
    ).toEqual({ changed: [], ownKeyMismatch: false, ownKeyReady: true });
  });

  test('a local identity from before version 3 is not ready until it has a signing pair', async () => {
    const legacy = await generateIdentityKeyPair();
    const session = new SenderKeySession(new InMemoryKeyStore(legacy));

    expect(
      await session.verifyIdentityKeys({
        members: [other(ALICE, await base64Of(legacy.publicKey))],
        selfId: ALICE,
      }),
    ).toEqual({ changed: [], ownKeyMismatch: false, ownKeyReady: false });
  });

  test('prepareEpoch fails closed when the roster self keys mismatch or omit selfId (F-10)', async () => {
    const alice = await member(ALICE);
    const bob = await member(BOB);

    const outcomeOf = async (members: readonly RosterEntry[]): Promise<string> =>
      alice.session.prepareEpoch({ keyEpoch: 1, members, roomId: ROOM, selfId: ALICE }).then(
        () => 'resolved',
        () => 'rejected',
      );

    expect(await outcomeOf([{ ...entryOf(bob), userId: ALICE }, entryOf(bob)])).toBe('rejected');
    expect(
      await outcomeOf([{ ...entryOf(alice), signingPublicKeyBase64: bob.signingPublicKeyBase64 }, entryOf(bob)]),
    ).toBe('rejected');
    expect(await outcomeOf([{ ...entryOf(alice), signingPublicKeyBase64: null }, entryOf(bob)])).toBe('rejected');
    expect(await outcomeOf([entryOf(bob)])).toBe('rejected');
    expect(await alice.store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBeNull();
  });

  test('trusting re-pins both new keys of other members only', async () => {
    const alice = await member(ALICE);
    await alice.session.verifyIdentityKeys({ members: [other(BOB, 'pk2')], selfId: ALICE });

    await alice.session.trustIdentityKeys({
      members: [other(ALICE, 'own'), other(BOB, 'new2', 'new-sig2')],
      selfId: ALICE,
    });

    expect(await alice.store.getPinnedKey(BOB)).toBe('new2.new-sig2');
    expect(await alice.store.getPinnedKey(ALICE)).toBeNull();
    expect(
      await alice.session.verifyIdentityKeys({ members: [other(BOB, 'new2', 'new-sig2')], selfId: ALICE }),
    ).toEqual({
      changed: [],
      ownKeyMismatch: false,
      ownKeyReady: true,
    });
  });

  test('two SenderKeySession instances sharing a store reserve distinct chainIndexes concurrently (F-03)', async () => {
    const alice = await member(ALICE);
    const bob = await member(BOB);
    const secondTab = new SenderKeySession(alice.store);
    const aliceEntry = entryOf(alice);
    const bobEntry = entryOf(bob);
    await alice.session.prepareEpoch({
      keyEpoch: 1,
      members: [aliceEntry, bobEntry],
      roomId: ROOM,
      selfId: ALICE,
    });

    const encrypted = await Promise.all([
      alice.session.encrypt({ idempotencyKey: 't1', keyEpoch: 1, roomId: ROOM, selfId: ALICE, text: 'a' }),
      secondTab.encrypt({ idempotencyKey: 't2', keyEpoch: 1, roomId: ROOM, selfId: ALICE, text: 'b' }),
      alice.session.encrypt({ idempotencyKey: 't3', keyEpoch: 1, roomId: ROOM, selfId: ALICE, text: 'c' }),
      secondTab.encrypt({ idempotencyKey: 't4', keyEpoch: 1, roomId: ROOM, selfId: ALICE, text: 'd' }),
    ]);

    expect(encrypted.map((item) => item.chainIndex).toSorted((a, b) => a - b)).toEqual([0, 1, 2, 3]);
  });

  test('decrypt binds envelope AAD to local selfId instead of server-supplied envelope.recipientId (F-04)', async () => {
    const alice = await member(ALICE);
    const bob = await member(BOB);
    const IMPOSTOR_RECIPIENT_ID = 99;
    // Wrap Alice's chain key to Bob's public key, but bind AAD to recipientId = 99 (server mismatch).
    const envelopes = await alice.session.prepareEpoch({
      keyEpoch: 1,
      members: [entryOf(alice), { ...entryOf(bob), userId: IMPOSTOR_RECIPIENT_ID }],
      roomId: ROOM,
      selfId: ALICE,
    });
    const forgedEnvelope = envelopes.find((env) => env.recipientId === IMPOSTOR_RECIPIENT_ID);
    if (!forgedEnvelope) {
      throw new Error('Expected envelope for impostor recipient id');
    }
    const encrypted = await alice.session.encrypt({
      idempotencyKey: 'k-f04',
      keyEpoch: 1,
      roomId: ROOM,
      selfId: ALICE,
      text: 'secret',
    });

    const outcome = await bob.session.decrypt(
      {
        ...encrypted,
        createdAt: '2026-11-12T10:00:00.000Z',
        id: '019a0000-0000-7000-8000-000000000099',
        idempotencyKey: 'k-f04',
        roomId: ROOM,
        senderId: ALICE,
      },
      async () => ({ ...forgedEnvelope, senderId: ALICE }),
      BOB,
    );

    expect(outcome).toEqual({ kind: 'undecryptable' });
    expect(await bob.store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBeNull();
  });

  test('pruneEpochKeys and deleteRoomKeys purge stale room keys while keeping identity and other rooms (F-05)', async () => {
    const alice = await member(ALICE);
    const bob = await member(BOB);
    const OTHER_ROOM = '019a0000-0000-7000-8000-000000000002';
    const aliceEntry = entryOf(alice);
    const bobEntry = entryOf(bob);

    await alice.session.prepareEpoch({
      keyEpoch: 1,
      members: [aliceEntry, bobEntry],
      roomId: ROOM,
      selfId: ALICE,
    });
    await alice.session.prepareEpoch({
      keyEpoch: 2,
      members: [aliceEntry, bobEntry],
      roomId: ROOM,
      selfId: ALICE,
    });
    await alice.session.prepareEpoch({
      keyEpoch: 1,
      members: [aliceEntry, bobEntry],
      roomId: OTHER_ROOM,
      selfId: ALICE,
    });

    await alice.session.pruneEpochKeys(ROOM, 2);
    expect(await alice.store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toBeNull();
    expect(await alice.store.getNextChainIndex(ROOM, 1)).toBeNull();
    expect(await alice.store.getChainKey({ keyEpoch: 2, roomId: ROOM, senderId: ALICE })).not.toBeNull();
    expect(await alice.store.getChainKey({ keyEpoch: 1, roomId: OTHER_ROOM, senderId: ALICE })).not.toBeNull();

    await alice.session.deleteRoomKeys(ROOM);
    expect(await alice.store.getChainKey({ keyEpoch: 2, roomId: ROOM, senderId: ALICE })).toBeNull();
    expect(await alice.store.getNextChainIndex(ROOM, 2)).toBeNull();
    expect(await alice.store.getChainKey({ keyEpoch: 1, roomId: OTHER_ROOM, senderId: ALICE })).not.toBeNull();
    expect(await alice.store.getIdentity()).not.toBeNull();
  });
});
