import { describe, expect, test } from 'bun:test';

import {
  hasSigningKeys,
  IndexedDbKeyStore,
  InMemoryKeyStore,
  KEY_STORES,
  upgradeKeyDatabase,
} from './messaging.crypto.key-store.ts';
import { generateIdentityKeyPair, generateSigningKeyPair } from './messaging.crypto.primitives.ts';
import { createChainKey } from './messaging.crypto.sender-keys.ts';

const OTHER_ROOM = '019a0000-0000-7000-8000-000000000002';
const ROOM = '019a0000-0000-7000-8000-000000000001';

describe('InMemoryKeyStore', () => {
  test('returns null for everything before anything is saved', async () => {
    const store = new InMemoryKeyStore();

    expect(await store.getIdentity()).toBeNull();
    expect(await store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: 7 })).toBeNull();
    expect(await store.getNextChainIndex(ROOM, 1)).toBeNull();
  });

  test('keeps the saved identity pair', async () => {
    const store = new InMemoryKeyStore();
    const identity = await generateIdentityKeyPair();

    await store.saveIdentity(identity);

    expect(await store.getIdentity()).toBe(identity);
  });

  test('keys chain keys by room, epoch and sender', async () => {
    const store = new InMemoryKeyStore();
    const { key } = await createChainKey();

    await store.saveChainKey({ keyEpoch: 1, roomId: ROOM, senderId: 7 }, key);

    expect(await store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: 7 })).toBe(key);
    expect(await store.getChainKey({ keyEpoch: 2, roomId: ROOM, senderId: 7 })).toBeNull();
    expect(await store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: 8 })).toBeNull();
  });

  test('keys the next own chain index by room and epoch', async () => {
    const store = new InMemoryKeyStore();

    await store.saveNextChainIndex(ROOM, 1, 5);

    expect(await store.getNextChainIndex(ROOM, 1)).toBe(5);
    expect(await store.getNextChainIndex(ROOM, 2)).toBeNull();
  });

  test('reserveNextChainIndex atomically allocates sequential indexes (F-03)', async () => {
    const store = new InMemoryKeyStore();

    const allocated = await Promise.all([
      store.reserveNextChainIndex(ROOM, 1),
      store.reserveNextChainIndex(ROOM, 1),
      store.reserveNextChainIndex(ROOM, 1),
    ]);

    expect(allocated).toEqual([0, 1, 2]);
    expect(await store.getNextChainIndex(ROOM, 1)).toBe(3);
  });

  test('deleteRoomKeys and pruneEpochKeys remove stale chain keys and indexes only (F-05)', async () => {
    const store = new InMemoryKeyStore();
    const identity = await generateIdentityKeyPair();
    const { key: k1 } = await createChainKey();
    const { key: k2 } = await createChainKey();
    const { key: otherKey } = await createChainKey();

    await store.saveIdentity(identity);
    await store.savePinnedKey(2, 'pk2');
    await store.saveChainKey({ keyEpoch: 1, roomId: ROOM, senderId: 1 }, k1);
    await store.saveChainKey({ keyEpoch: 2, roomId: ROOM, senderId: 1 }, k2);
    await store.saveChainKey({ keyEpoch: 1, roomId: OTHER_ROOM, senderId: 1 }, otherKey);
    await store.saveNextChainIndex(ROOM, 1, 4);
    await store.saveNextChainIndex(ROOM, 2, 1);
    await store.saveNextChainIndex(OTHER_ROOM, 1, 7);

    await store.pruneEpochKeys(ROOM, 2);

    expect(await store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: 1 })).toBeNull();
    expect(await store.getNextChainIndex(ROOM, 1)).toBeNull();
    expect(await store.getChainKey({ keyEpoch: 2, roomId: ROOM, senderId: 1 })).toBe(k2);
    expect(await store.getNextChainIndex(ROOM, 2)).toBe(1);
    expect(await store.getChainKey({ keyEpoch: 1, roomId: OTHER_ROOM, senderId: 1 })).toBe(otherKey);
    expect(await store.getNextChainIndex(OTHER_ROOM, 1)).toBe(7);

    await store.deleteRoomKeys(ROOM);

    expect(await store.getChainKey({ keyEpoch: 2, roomId: ROOM, senderId: 1 })).toBeNull();
    expect(await store.getNextChainIndex(ROOM, 2)).toBeNull();
    expect(await store.getChainKey({ keyEpoch: 1, roomId: OTHER_ROOM, senderId: 1 })).toBe(otherKey);
    expect(await store.getNextChainIndex(OTHER_ROOM, 1)).toBe(7);
    expect(await store.getIdentity()).toBe(identity);
    expect(await store.getPinnedKey(2)).toBe('pk2');
  });
});

function makeIdbRequest<T>(result: T): IDBRequest<T> {
  const target = new EventTarget();
  Object.defineProperty(target, 'result', { value: result });
  queueMicrotask(() => {
    target.dispatchEvent(new Event('success'));
  });
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- minimal fake IDBRequest double
  return target as IDBRequest<T>;
}

/**
 * Minimal synchronous-request fake IDBFactory to verify IndexedDbKeyStore transactions. `seed` holds records already
 * stored by an older version (store name to key to value); `versions` records the version each `open` asked for.
 */
function fakeIdbFactory(seed: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {}): {
  readonly factory: IDBFactory;
  readonly stores: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
  readonly transactions: Array<{ readonly mode: string; readonly stores: readonly string[] }>;
  readonly versions: Array<number | undefined>;
} {
  const stores = new Map<string, Map<string, unknown>>();
  for (const name of KEY_STORES) {
    stores.set(name, new Map(Object.entries(seed[name] ?? {})));
  }
  const versions: Array<number | undefined> = [];
  const transactions: Array<{ readonly mode: string; readonly stores: readonly string[] }> = [];

  const database = {
    transaction(storeNames: readonly string[] | string, mode = 'readonly') {
      const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
      transactions.push({ mode, stores: names });
      const txTarget = new EventTarget();
      let pending = 0;
      let scheduled = false;
      const finishIfIdle = (): void => {
        if (!scheduled) {
          scheduled = true;
          queueMicrotask(() => {
            if (pending === 0) {
              txTarget.dispatchEvent(new Event('complete'));
            }
          });
        }
      };
      const track = <T>(result: T): IDBRequest<T> => {
        pending += 1;
        const req = makeIdbRequest(result);
        req.addEventListener('success', () => {
          pending -= 1;
          if (pending === 0) {
            queueMicrotask(() => {
              if (pending === 0) {
                txTarget.dispatchEvent(new Event('complete'));
              }
            });
          }
        });
        return req;
      };
      return Object.assign(txTarget, {
        objectStore(name: string) {
          const map = stores.get(name) ?? new Map<string, unknown>();
          return {
            delete(key: string) {
              map.delete(key);
              finishIfIdle();
              return track(null);
            },
            get(key: string) {
              return track(map.get(key));
            },
            getAllKeys() {
              return track([...map.keys()]);
            },
            put(value: unknown, key: string) {
              map.set(key, value);
              finishIfIdle();
              return track(key);
            },
          };
        },
      });
    },
  };

  const factory: IDBFactory = {
    cmp(): number {
      throw new Error('not used');
    },
    async databases(): Promise<IDBDatabaseInfo[]> {
      return [];
    },
    deleteDatabase(): IDBOpenDBRequest {
      throw new Error('not used');
    },
    open(_name: string, version?: number): IDBOpenDBRequest {
      versions.push(version);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- minimal fake IDBOpenDBRequest double
      return makeIdbRequest(database) as unknown as IDBOpenDBRequest;
    },
  };

  return { factory, stores, transactions, versions };
}

describe('IndexedDbKeyStore', () => {
  test('reserveNextChainIndex uses a single readwrite transaction per reservation (F-03)', async () => {
    const { factory, transactions } = fakeIdbFactory();
    const store = new IndexedDbKeyStore(1, factory);

    expect(await store.reserveNextChainIndex(ROOM, 1)).toBe(0);
    expect(await store.reserveNextChainIndex(ROOM, 1)).toBe(1);
    expect(transactions).toEqual([
      { mode: 'readwrite', stores: ['chainIndexes'] },
      { mode: 'readwrite', stores: ['chainIndexes'] },
    ]);
  });

  test('pruneEpochKeys and deleteRoomKeys purge keys and indexes in one transaction (F-05)', async () => {
    const { factory } = fakeIdbFactory();
    const store = new IndexedDbKeyStore(1, factory);
    const { key: k1 } = await createChainKey();
    const { key: k2 } = await createChainKey();
    const { key: otherKey } = await createChainKey();

    await store.saveChainKey({ keyEpoch: 1, roomId: ROOM, senderId: 1 }, k1);
    await store.saveChainKey({ keyEpoch: 2, roomId: ROOM, senderId: 1 }, k2);
    await store.saveChainKey({ keyEpoch: 1, roomId: OTHER_ROOM, senderId: 1 }, otherKey);
    await store.saveNextChainIndex(ROOM, 1, 2);
    await store.saveNextChainIndex(ROOM, 2, 1);
    await store.saveNextChainIndex(OTHER_ROOM, 1, 5);

    await store.pruneEpochKeys(ROOM, 2);
    expect(await store.getChainKey({ keyEpoch: 1, roomId: ROOM, senderId: 1 })).toBeNull();
    expect(await store.getNextChainIndex(ROOM, 1)).toBeNull();
    expect(await store.getChainKey({ keyEpoch: 2, roomId: ROOM, senderId: 1 })).toBe(k2);
    expect(await store.getNextChainIndex(ROOM, 2)).toBe(1);

    await store.deleteRoomKeys(ROOM);
    expect(await store.getChainKey({ keyEpoch: 2, roomId: ROOM, senderId: 1 })).toBeNull();
    expect(await store.getNextChainIndex(ROOM, 2)).toBeNull();
    expect(await store.getChainKey({ keyEpoch: 1, roomId: OTHER_ROOM, senderId: 1 })).toBe(otherKey);
    expect(await store.getNextChainIndex(OTHER_ROOM, 1)).toBe(5);
  });

  test('saveReceiveChainStep refuses to overwrite a different signature or rewind index and evicts oldest skipped keys (F-21, F-23, F-26)', async () => {
    const { factory } = fakeIdbFactory();
    const store = new IndexedDbKeyStore(1, factory);
    const { key: k1 } = await createChainKey();
    const { key: k2 } = await createChainKey();
    const { key: kOther } = await createChainKey();
    const { key: s0 } = await createChainKey();
    const { key: s1 } = await createChainKey();
    const { key: s2 } = await createChainKey();
    const id = { keyEpoch: 1, roomId: ROOM, senderId: 2 };

    await store.saveReceiveChainStep(
      id,
      { chainKey: k1, envelopeSignature: 'sig-A', index: 3 },
      [
        { id: { ...id, chainIndex: 0 }, key: s0 },
        { id: { ...id, chainIndex: 1 }, key: s1 },
        { id: { ...id, chainIndex: 2 }, key: s2 },
      ],
      2,
    );
    // Oldest skipped key (0) evicted; newest (1, 2) kept.
    expect(await store.getSkippedMessageKey({ ...id, chainIndex: 0 })).toBeNull();
    expect(await store.getSkippedMessageKey({ ...id, chainIndex: 1 })).toBe(s1);
    expect(await store.getSkippedMessageKey({ ...id, chainIndex: 2 })).toBe(s2);

    // Rewinding index (2 <= 3) is ignored.
    await store.saveReceiveChainStep(id, { chainKey: k2, envelopeSignature: 'sig-A', index: 2 }, [], 2);
    const afterRewind = await store.getChainState(id);
    expect(afterRewind?.index).toBe(3);

    // Overwriting with a different envelope signature is refused (F-26).
    await store.saveReceiveChainStep(id, { chainKey: kOther, envelopeSignature: 'sig-B', index: 9 }, [], 2);
    const kept = await store.getChainState(id);
    expect(kept?.envelopeSignature).toBe('sig-A');
    expect(kept?.chainKey).toBe(k1);
    expect(kept?.index).toBe(3);

    // saveSendChainStep updates both chainKeys and chainIndexes in one transaction.
    const ownId = { keyEpoch: 1, roomId: ROOM, senderId: 1 };
    await store.saveSendChainStep(ownId, { chainKey: k2, envelopeSignature: 'own-sig', index: 4 });
    const ownState = await store.getChainState(ownId);
    expect(ownState?.index).toBe(4);
    expect(await store.getNextChainIndex(ROOM, 1)).toBe(4);
  });
});

describe('IndexedDbKeyStore signing identity (F-01, version 3)', () => {
  test('a version 2 database opens at version 3 and keeps its X25519 identity, without signing keys', async () => {
    const identity = await generateIdentityKeyPair();
    const { factory, versions } = fakeIdbFactory({
      identity: { self: { privateKey: identity.privateKey, publicKey: identity.publicKey } },
    });
    const store = new IndexedDbKeyStore(1, factory);

    const kept = await store.getIdentity();

    expect(versions).toEqual([4]);
    expect(kept?.privateKey).toBe(identity.privateKey);
    expect(kept?.publicKey).toBe(identity.publicKey);
    expect(kept !== null && hasSigningKeys(kept)).toBe(false);
  });

  test('saves the signing pair in the identity record and reads both pairs back', async () => {
    const identity = await generateIdentityKeyPair();
    const signing = await generateSigningKeyPair();
    const { factory, stores } = fakeIdbFactory();
    const store = new IndexedDbKeyStore(1, factory);

    await store.saveIdentity({
      ...identity,
      signingPrivateKey: signing.privateKey,
      signingPublicKey: signing.publicKey,
    });

    expect(stores.get('identity')?.get('self')).toEqual({
      privateKey: identity.privateKey,
      publicKey: identity.publicKey,
      signingPrivateKey: signing.privateKey,
      signingPublicKey: signing.publicKey,
    });
    const read = await store.getIdentity();
    expect(read !== null && hasSigningKeys(read)).toBe(true);
    expect(read).toEqual({
      privateKey: identity.privateKey,
      publicKey: identity.publicKey,
      signingPrivateKey: signing.privateKey,
      signingPublicKey: signing.publicKey,
    });
  });

  test('a record with only half of the signing pair is not an identity', async () => {
    const identity = await generateIdentityKeyPair();
    const signing = await generateSigningKeyPair();
    const half = { privateKey: identity.privateKey, publicKey: identity.publicKey };
    const onlyPrivate = fakeIdbFactory({ identity: { self: { ...half, signingPrivateKey: signing.privateKey } } });
    const onlyPublic = fakeIdbFactory({ identity: { self: { ...half, signingPublicKey: signing.publicKey } } });
    const notAKey = fakeIdbFactory({
      identity: { self: { ...half, signingPrivateKey: 'x', signingPublicKey: signing.publicKey } },
    });

    expect(await new IndexedDbKeyStore(1, onlyPrivate.factory).getIdentity()).toBeNull();
    expect(await new IndexedDbKeyStore(1, onlyPublic.factory).getIdentity()).toBeNull();
    expect(await new IndexedDbKeyStore(1, notAKey.factory).getIdentity()).toBeNull();
  });
});

describe('pinned identity keys (S5)', () => {
  test('are null before the first sight and kept per peer user afterwards', async () => {
    const store = new InMemoryKeyStore();
    expect(await store.getPinnedKey(2)).toBeNull();

    await store.savePinnedKey(2, 'pk2');
    await store.savePinnedKey(3, 'pk3');

    expect(await store.getPinnedKey(2)).toBe('pk2');
    expect(await store.getPinnedKey(3)).toBe('pk3');
  });

  test('a later save replaces the pin (trusting a new key)', async () => {
    const store = new InMemoryKeyStore();
    await store.savePinnedKey(2, 'old');

    await store.savePinnedKey(2, 'new');

    expect(await store.getPinnedKey(2)).toBe('new');
  });
});

/** The part of IDBDatabase the upgrade touches. */
function fakeDatabase(existing: readonly string[]): {
  created: string[];
  database: Parameters<typeof upgradeKeyDatabase>[0];
} {
  const names = new Set(existing);
  const created: string[] = [];
  return {
    created,
    database: {
      createObjectStore: (name: string) => {
        names.add(name);
        created.push(name);
      },
      objectStoreNames: { contains: (name: string) => names.has(name) },
    },
  };
}

describe('upgradeKeyDatabase', () => {
  test('a new database gets every store', () => {
    const { created, database } = fakeDatabase([]);

    upgradeKeyDatabase(database);

    expect(created.toSorted()).toEqual([...KEY_STORES].toSorted());
    expect(created).toContain('pinnedKeys');
  });

  test('a version 1 database keeps its stores and gains the newer stores', () => {
    const { created, database } = fakeDatabase(['chainIndexes', 'chainKeys', 'identity']);

    upgradeKeyDatabase(database);

    expect(created.toSorted()).toEqual(['pinnedKeys', 'skippedKeys']);
  });

  test('a version 2 database keeps every store: version 3 only adds fields to the identity record', () => {
    const { created, database } = fakeDatabase([...KEY_STORES]);

    upgradeKeyDatabase(database);

    expect(created).toEqual([]);
  });

  test('a version 3 database gains only the skippedKeys store on upgrade to version 4 (F-02)', () => {
    const { created, database } = fakeDatabase(['chainIndexes', 'chainKeys', 'identity', 'pinnedKeys']);

    upgradeKeyDatabase(database);

    expect(created).toEqual(['skippedKeys']);
  });
});
