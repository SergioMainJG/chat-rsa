import { describe, expect, test } from 'bun:test';

import { IndexedDbKeyStore, InMemoryKeyStore, KEY_STORES, upgradeKeyDatabase } from './messaging.crypto.key-store.ts';
import { generateIdentityKeyPair } from './messaging.crypto.primitives.ts';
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

/** Minimal synchronous-request fake IDBFactory to verify IndexedDbKeyStore transactions. */
function fakeIdbFactory(): {
  readonly factory: IDBFactory;
  readonly transactions: Array<{ readonly mode: string; readonly stores: readonly string[] }>;
} {
  const stores = new Map<string, Map<string, unknown>>();
  for (const name of KEY_STORES) {
    stores.set(name, new Map());
  }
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
    open(): IDBOpenDBRequest {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- minimal fake IDBOpenDBRequest double
      return makeIdbRequest(database) as unknown as IDBOpenDBRequest;
    },
  };

  return { factory, transactions };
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

  test('a version 1 database keeps its stores and only gains the pinned keys store', () => {
    const { created, database } = fakeDatabase(['chainIndexes', 'chainKeys', 'identity']);

    upgradeKeyDatabase(database);

    expect(created).toEqual(['pinnedKeys']);
  });
});
