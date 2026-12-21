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

    // A message past the 256-key skip cap is refused without advancing the ratchet state.
    const stateBeforeCap = await bob.store.getChainState({ keyEpoch: 1, roomId: ROOM, senderId: ALICE });
    const pastCap = view({ ...f2, chainIndex: 300, keyEpoch: 1 }, { idempotencyKey: 'past-cap', senderId: ALICE });
    expect(await bob.session.decrypt(pastCap, server.loaderFor(BOB), BOB)).toEqual({ kind: 'undecryptable' });
    expect(await bob.store.getChainState({ keyEpoch: 1, roomId: ROOM, senderId: ALICE })).toEqual(stateBeforeCap);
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

  test('a member listed without a signing key is neither pinned nor reported as changed', async () => {
    const alice = await member(ALICE);
    await alice.store.savePinnedKey(3, 'pk3.sig-pk3');

    expect(
      await alice.session.verifyIdentityKeys({
        members: [other(BOB, 'pk2', null), other(3, 'pk3', null)],
        selfId: ALICE,
      }),
    ).toEqual({ changed: [], ownKeyMismatch: false, ownKeyReady: true });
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
