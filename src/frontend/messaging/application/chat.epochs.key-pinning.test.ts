// S5 (finding 4): trust on first use. A server that swaps a member's identity key must never be
// handed this user's chain key: the whole room epoch stays unwrapped until the user trusts the key.
import { describe, expect, test } from 'bun:test';

import type { IdentityKeyView } from '../../../shared/contracts/messaging.contract.ts';
import type { ApiOutcome } from './chat.api.ts';

import { InMemoryKeyStore } from '../crypto/messaging.crypto.key-store.ts';
import {
  exportPublicKey,
  generateIdentityKeyPair,
  generateSigningKeyPair,
} from '../crypto/messaging.crypto.primitives.ts';
import { type SenderKeyEnvelopeUpload, SenderKeySession } from '../crypto/messaging.crypto.session.ts';
import { EnvelopeRetryQueue, EpochKeeper } from './chat.epochs.ts';

const ALICE = 1;
const BOB = 2;
const CAROL = 3;

/** A public key as the 32 raw bytes in base64 that the server lists. */
type PublicKeys = { readonly publicKey: string; readonly signingPublicKey: string };

async function base64Of(publicKey: CryptoKey): Promise<string> {
  const raw = await exportPublicKey(publicKey);
  return raw.toBase64();
}

async function publicKeys(): Promise<PublicKeys> {
  const pair = await generateIdentityKeyPair();
  const signing = await generateSigningKeyPair();
  return {
    publicKey: await base64Of(pair.publicKey),
    signingPublicKey: await base64Of(signing.publicKey),
  };
}

/** The TOFU pin of both keys. */
function pinOf({ publicKey, signingPublicKey }: PublicKeys): string {
  return `${publicKey}.${signingPublicKey}`;
}

async function setup(): Promise<{
  readonly identities: Map<string, IdentityKeyView[]>;
  readonly keeper: EpochKeeper;
  readonly keys: Record<'alice' | 'bob' | 'carol' | 'mallory', PublicKeys>;
  readonly store: InMemoryKeyStore;
  readonly uploads: Array<{ envelopes: readonly SenderKeyEnvelopeUpload[]; keyEpoch: number; roomId: string }>;
}> {
  const store = new InMemoryKeyStore();
  const session = new SenderKeySession(store);
  let aliceKeys: PublicKeys = { publicKey: '', signingPublicKey: '' };
  await session.ensureIdentity(async (published) => {
    aliceKeys = published;
  });
  const keys = {
    alice: aliceKeys,
    bob: await publicKeys(),
    carol: await publicKeys(),
    mallory: await publicKeys(),
  };
  const identities = new Map<string, IdentityKeyView[]>([
    [
      'r1',
      [
        { ...keys.alice, userId: ALICE },
        { ...keys.bob, userId: BOB },
      ],
    ],
    [
      'r2',
      [
        { ...keys.alice, userId: ALICE },
        { ...keys.carol, userId: CAROL },
      ],
    ],
  ]);
  const uploads: Array<{ envelopes: readonly SenderKeyEnvelopeUpload[]; keyEpoch: number; roomId: string }> = [];
  const keeper = new EpochKeeper({
    api: {
      roomKeys: async (roomId): Promise<ApiOutcome<IdentityKeyView[]>> => ({
        kind: 'ok',
        value: [...(identities.get(roomId) ?? [])],
      }),
      uploadSenderKeys: async (roomId, keyEpoch, envelopes) => {
        uploads.push({ envelopes, keyEpoch, roomId });
        return { kind: 'ok', value: null };
      },
    },
    crypto: session,
    queue: new EnvelopeRetryQueue(),
    selfId: ALICE,
  });
  return { identities, keeper, keys, store, uploads };
}

describe('EpochKeeper identity key pinning', () => {
  test('first sight pins the other members and wraps the epoch as before', async () => {
    const { keeper, keys, store, uploads } = await setup();

    expect(await keeper.ensureEpoch('r1', 1, [ALICE, BOB])).toBe(true);

    expect(await store.getPinnedKey(BOB)).toBe(pinOf(keys.bob));
    expect(await store.getPinnedKey(ALICE)).toBeNull();
    expect(uploads.map(({ envelopes }) => envelopes.map(({ recipientId }) => recipientId))).toEqual([[ALICE, BOB]]);
    expect(keeper.changedMembers('r1')).toEqual([]);
  });

  test('the same key on a later epoch keeps wrapping', async () => {
    const { keeper } = await setup();
    await keeper.ensureEpoch('r1', 1, [ALICE, BOB]);

    expect(await keeper.ensureEpoch('r1', 2, [ALICE, BOB])).toBe(true);
    expect(keeper.changedMembers('r1')).toEqual([]);
  });

  test('a changed key wraps nothing for the room, not even for the unchanged members, and leaves other rooms alone', async () => {
    const { identities, keeper, keys, store, uploads } = await setup();
    await keeper.ensureEpoch('r1', 1, [ALICE, BOB]);
    identities.set('r1', [
      { ...keys.alice, userId: ALICE },
      { ...keys.mallory, userId: BOB },
    ]);

    expect(await keeper.ensureEpoch('r1', 2, [ALICE, BOB])).toBe(false);

    expect(keeper.changedMembers('r1')).toEqual([BOB]);
    expect(uploads.filter((upload) => upload.keyEpoch === 2)).toEqual([]);
    expect(await store.getChainKey({ keyEpoch: 2, roomId: 'r1', senderId: ALICE })).toBeNull();
    expect(await store.getPinnedKey(BOB)).toBe(pinOf(keys.bob));
    expect(await keeper.ensureEpoch('r2', 1, [ALICE, CAROL])).toBe(true);
    expect(keeper.changedMembers('r2')).toEqual([]);
  });

  test('trusting the new key re-pins it and the next ensureEpoch wraps for it', async () => {
    const { identities, keeper, keys, store, uploads } = await setup();
    await keeper.ensureEpoch('r1', 1, [ALICE, BOB]);
    identities.set('r1', [
      { ...keys.alice, userId: ALICE },
      { ...keys.mallory, userId: BOB },
    ]);
    await keeper.ensureEpoch('r1', 2, [ALICE, BOB]);

    await keeper.trustChangedKeys('r1');

    expect(keeper.changedMembers('r1')).toEqual([]);
    expect(await store.getPinnedKey(BOB)).toBe(pinOf(keys.mallory));
    expect(await keeper.ensureEpoch('r1', 2, [ALICE, BOB])).toBe(true);
    expect(uploads.filter((upload) => upload.keyEpoch === 2).map(({ envelopes }) => envelopes.length)).toEqual([2]);
  });

  test('a key published late is a first sight: pinned without a warning (late identity key path)', async () => {
    const { identities, keeper, keys, store } = await setup();
    identities.set('r1', [{ ...keys.alice, userId: ALICE }]);
    expect(await keeper.ensureEpoch('r1', 1, [ALICE, BOB])).toBe(false);
    expect(keeper.changedMembers('r1')).toEqual([]);

    identities.set('r1', [
      { ...keys.alice, userId: ALICE },
      { ...keys.bob, userId: BOB },
    ]);

    expect(await keeper.ensureEpoch('r1', 1, [ALICE, BOB])).toBe(true);
    expect(await store.getPinnedKey(BOB)).toBe(pinOf(keys.bob));
    expect(keeper.changedMembers('r1')).toEqual([]);
  });

  test('a substituted or second-device self identity key refuses to prepare the epoch without adding selfId to changedMembers (F-10)', async () => {
    const { identities, keeper, keys, store, uploads } = await setup();
    identities.set('r1', [
      { ...keys.mallory, userId: ALICE },
      { ...keys.bob, userId: BOB },
    ]);

    expect(await keeper.ensureEpoch('r1', 1, [ALICE, BOB])).toBe(false);

    expect(keeper.changedMembers('r1')).toEqual([]);
    expect(keeper.hasOwnKeyMismatch('r1')).toBe(true);
    expect(uploads).toEqual([]);
    expect(await store.getChainKey({ keyEpoch: 1, roomId: 'r1', senderId: ALICE })).toBeNull();

    await keeper.trustChangedKeys('r1');
    expect(keeper.changedMembers('r1')).toEqual([]);
    expect(keeper.hasOwnKeyMismatch('r1')).toBe(true);
    expect(uploads).toEqual([]);
  });

  test('a missing local identity holds the epoch back without warning or mismatch (F-10)', async () => {
    const keys = { alice: await publicKeys(), bob: await publicKeys() };
    const uploads: Array<{ envelopes: readonly SenderKeyEnvelopeUpload[]; keyEpoch: number; roomId: string }> = [];
    const store = new InMemoryKeyStore();
    const keeper = new EpochKeeper({
      api: {
        roomKeys: async (): Promise<ApiOutcome<IdentityKeyView[]>> => ({
          kind: 'ok',
          value: [
            { ...keys.alice, userId: ALICE },
            { ...keys.bob, userId: BOB },
          ],
        }),
        uploadSenderKeys: async (roomId, keyEpoch, envelopes) => {
          uploads.push({ envelopes, keyEpoch, roomId });
          return { kind: 'ok', value: null };
        },
      },
      crypto: new SenderKeySession(store),
      queue: new EnvelopeRetryQueue(),
      selfId: ALICE,
    });

    expect(await keeper.ensureEpoch('r1', 1, [ALICE, BOB])).toBe(false);
    expect(keeper.changedMembers('r1')).toEqual([]);
    expect(keeper.hasOwnKeyMismatch('r1')).toBe(false);
    expect(uploads).toEqual([]);
  });

  test('a changed signing key with the same X25519 key wraps nothing and is reported (F-01)', async () => {
    const { identities, keeper, keys, store, uploads } = await setup();
    await keeper.ensureEpoch('r1', 1, [ALICE, BOB]);
    identities.set('r1', [
      { ...keys.alice, userId: ALICE },
      { publicKey: keys.bob.publicKey, signingPublicKey: keys.mallory.signingPublicKey, userId: BOB },
    ]);

    expect(await keeper.ensureEpoch('r1', 2, [ALICE, BOB])).toBe(false);

    expect(keeper.changedMembers('r1')).toEqual([BOB]);
    expect(uploads.filter((upload) => upload.keyEpoch === 2)).toEqual([]);
    expect(await store.getPinnedKey(BOB)).toBe(pinOf(keys.bob));
  });

  test('a pin from before signing keys upgrades without a warning when its X25519 key matches (F-01)', async () => {
    const { keeper, keys, store } = await setup();
    await store.savePinnedKey(BOB, keys.bob.publicKey);

    expect(await keeper.ensureEpoch('r1', 1, [ALICE, BOB])).toBe(true);

    expect(keeper.changedMembers('r1')).toEqual([]);
    expect(await store.getPinnedKey(BOB)).toBe(pinOf(keys.bob));
  });

  test('a member listed without a signing key holds the room back without a warning until it publishes one', async () => {
    const { identities, keeper, keys, store, uploads } = await setup();
    identities.set('r1', [
      { ...keys.alice, userId: ALICE },
      { publicKey: keys.bob.publicKey, signingPublicKey: null, userId: BOB },
    ]);

    expect(await keeper.ensureEpoch('r1', 1, [ALICE, BOB])).toBe(false);
    expect(keeper.changedMembers('r1')).toEqual([]);
    expect(keeper.hasOwnKeyMismatch('r1')).toBe(false);
    expect(uploads).toEqual([]);
    expect(await store.getPinnedKey(BOB)).toBeNull();

    identities.set('r1', [
      { ...keys.alice, userId: ALICE },
      { ...keys.bob, userId: BOB },
    ]);

    expect(await keeper.ensureEpoch('r1', 1, [ALICE, BOB])).toBe(true);
    expect(await store.getPinnedKey(BOB)).toBe(pinOf(keys.bob));
  });

  test('a substituted own signing key is an own key mismatch; an own entry without one waits without a mismatch (F-10)', async () => {
    const { identities, keeper, keys, store, uploads } = await setup();
    identities.set('r1', [
      { publicKey: keys.alice.publicKey, signingPublicKey: keys.mallory.signingPublicKey, userId: ALICE },
      { ...keys.bob, userId: BOB },
    ]);

    expect(await keeper.ensureEpoch('r1', 1, [ALICE, BOB])).toBe(false);
    expect(keeper.hasOwnKeyMismatch('r1')).toBe(true);
    expect(keeper.changedMembers('r1')).toEqual([]);

    identities.set('r1', [
      { publicKey: keys.alice.publicKey, signingPublicKey: null, userId: ALICE },
      { ...keys.bob, userId: BOB },
    ]);

    expect(await keeper.ensureEpoch('r1', 1, [ALICE, BOB])).toBe(false);
    expect(keeper.hasOwnKeyMismatch('r1')).toBe(false);
    expect(keeper.changedMembers('r1')).toEqual([]);
    expect(uploads).toEqual([]);
    expect(await store.getChainKey({ keyEpoch: 1, roomId: 'r1', senderId: ALICE })).toBeNull();
  });
});
