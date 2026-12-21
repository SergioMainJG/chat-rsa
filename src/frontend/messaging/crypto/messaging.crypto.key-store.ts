/**
 * Where this browser keeps its keys. Every `CryptoKey` stored here is non-extractable; IndexedDB
 * stores the key objects themselves (they are structured-cloneable), never their bytes.
 */
import type { IdentityKeyPair } from './messaging.crypto.primitives.ts';

/**
 * A version 3 identity: the X25519 pair plus the Ed25519 signing pair (F-01). Both private keys are
 * non-extractable. An identity created before version 3 has only the X25519 pair.
 */
export type SigningIdentity = IdentityKeyPair & {
  readonly signingPrivateKey: CryptoKey;
  readonly signingPublicKey: CryptoKey;
};

/** One sender's chain key in one room epoch. */
export type ChainKeyId = {
  readonly keyEpoch: number;
  readonly roomId: string;
  readonly senderId: number;
};

/** Ratchet state for one sender in one room epoch (F-02). */
export type ChainState = {
  readonly chainKey: CryptoKey;
  /** Envelope signature that established this chain (null for own/legacy chains). */
  readonly envelopeSignature: null | string;
  /** Next chainIndex expected from `chainKey` (starts at 0). */
  readonly index: number;
};

/** One skipped message key kept for out-of-order delivery (F-02). */
export type KeyStore = {
  /** Number of skipped message keys stored for one `(roomId, keyEpoch, senderId)` (F-02). */
  countSkippedMessageKeys: (id: ChainKeyId) => Promise<number>;
  deleteChainKey: (id: ChainKeyId) => Promise<void>;
  /** Removes every chain key, chain index, and skipped message key stored for `roomId` (F-05). */
  deleteRoomKeys: (roomId: string) => Promise<void>;
  deleteSkippedMessageKey: (id: SkippedKeyId) => Promise<void>;
  getChainKey: (id: ChainKeyId) => Promise<CryptoKey | null>;
  getChainState: (id: ChainKeyId) => Promise<ChainState | null>;
  /** The local identity; a record from before version 3 has no signing pair (`hasSigningKeys`). */
  getIdentity: () => Promise<IdentityKeyPair | null | SigningIdentity>;
  /** The chain index this user's next message in the epoch must use, or null before the first one. */
  getNextChainIndex: (roomId: string, keyEpoch: number) => Promise<null | number>;
  /**
   * The identity pin of another user on first sight (S5), or null: `<x25519>.<ed25519>` in base64,
   * or only the X25519 key for a pin made before signing keys existed.
   */
  getPinnedKey: (userId: number) => Promise<null | string>;
  getSkippedMessageKey: (id: SkippedKeyId) => Promise<CryptoKey | null>;
  /**
   * Removes chain keys, chain indexes, and skipped keys for `roomId` with `keyEpoch < keepEpoch`
   * (F-05).
   */
  pruneEpochKeys: (roomId: string, keepEpoch: number) => Promise<void>;
  /** Atomically reads the next chain index for `(roomId, keyEpoch)` and increments it (F-03). */
  reserveNextChainIndex: (roomId: string, keyEpoch: number) => Promise<number>;
  saveChainKey: (id: ChainKeyId, key: CryptoKey) => Promise<void>;
  saveChainState: (id: ChainKeyId, state: ChainState) => Promise<void>;
  saveIdentity: (identity: IdentityKeyPair | SigningIdentity) => Promise<void>;
  saveNextChainIndex: (roomId: string, keyEpoch: number, index: number) => Promise<void>;
  /** Pins (or, when the user trusts a new key, re-pins) another user's identity public keys. */
  savePinnedKey: (userId: number, pin: string) => Promise<void>;
  /**
   * Atomically updates a peer's receive chain state and skipped message keys in one readwrite
   * transaction without rewinding `index`, evicting the oldest skipped keys past `maxSkipped`
   * (F-21, F-23).
   */
  saveReceiveChainStep: (
    id: ChainKeyId,
    nextState: ChainState,
    skipped: ReadonlyArray<{ readonly id: SkippedKeyId; readonly key: CryptoKey }>,
    maxSkipped: number,
  ) => Promise<void>;
  /**
   * Replaces the own sending chain state and updates `chainIndexes` in a single readwrite
   * transaction so no two sends can ever reuse a step (F-02, F-03).
   */
  saveSendChainStep: (id: ChainKeyId, nextState: ChainState) => Promise<void>;
  saveSkippedMessageKeys: (
    entries: ReadonlyArray<{ readonly id: SkippedKeyId; readonly key: CryptoKey }>,
  ) => Promise<void>;
};

export type SkippedKeyId = ChainKeyId & {
  readonly chainIndex: number;
};

export const KEY_DATABASE = 'chat-rsa.keys';

/** One key database per user, so two accounts on one browser never share an identity (S13). */
export function keyDatabaseName(userId: number): string {
  return `${KEY_DATABASE}.${userId}`;
}

const CHAIN_INDEXES = 'chainIndexes';
const CHAIN_KEYS = 'chainKeys';
const IDENTITY = 'identity';
const IDENTITY_ID = 'self';
const PINNED_KEYS = 'pinnedKeys';
const SKIPPED_KEYS = 'skippedKeys';
/**
 * Version 2 added PINNED_KEYS. Version 3 adds `signingPrivateKey` and `signingPublicKey` to the
 * identity record (F-01). Version 4 adds SKIPPED_KEYS for out-of-order ratchet delivery (F-02).
 */
const KEY_DATABASE_VERSION = 4;

/** Every object store of the key database. */
export const KEY_STORES: readonly string[] = [
  CHAIN_INDEXES,
  CHAIN_KEYS,
  IDENTITY,
  PINNED_KEYS,
  SKIPPED_KEYS,
];

/** True when the identity carries its Ed25519 signing pair (version 3). */
export function hasSigningKeys(identity: IdentityKeyPair): identity is SigningIdentity {
  return (
    'signingPrivateKey' in identity &&
    'signingPublicKey' in identity &&
    identity.signingPrivateKey instanceof CryptoKey &&
    identity.signingPublicKey instanceof CryptoKey
  );
}

/** Creates the stores a database opened at an older version lacks; existing stores are kept. */
export function upgradeKeyDatabase(database: {
  readonly createObjectStore: (name: string) => unknown;
  readonly objectStoreNames: Pick<DOMStringList, 'contains'>;
}): void {
  for (const store of KEY_STORES) {
    if (!database.objectStoreNames.contains(store)) {
      database.createObjectStore(store);
    }
  }
}

/* eslint-disable @typescript-eslint/require-await -- the in-memory adapter answers synchronously but must keep the async port shape */
/** Keys in memory only: for tests, and for browsers without IndexedDB (lost on reload). */
export class InMemoryKeyStore implements KeyStore {
  private readonly chainIndexes = new Map<string, number>();
  private readonly chainKeys = new Map<string, ChainState>();
  private identity: IdentityKeyPair | null | SigningIdentity;
  private readonly pinnedKeys = new Map<number, string>();
  private readonly skippedKeys = new Map<string, CryptoKey>();

  constructor(identity: IdentityKeyPair | null | SigningIdentity = null) {
    this.identity = identity;
  }

  async countSkippedMessageKeys(id: ChainKeyId): Promise<number> {
    let count = 0;
    for (const key of this.skippedKeys.keys()) {
      const parsed = parseSenderKey(key);
      if (
        parsed !== null &&
        parsed.roomId === id.roomId &&
        parsed.keyEpoch === id.keyEpoch &&
        parsed.senderId === id.senderId
      ) {
        count += 1;
      }
    }
    return count;
  }

  async deleteChainKey(id: ChainKeyId): Promise<void> {
    this.chainKeys.delete(chainKeyIdOf(id));
    for (const key of this.skippedKeys.keys()) {
      const parsed = parseSenderKey(key);
      if (
        parsed !== null &&
        parsed.roomId === id.roomId &&
        parsed.keyEpoch === id.keyEpoch &&
        parsed.senderId === id.senderId
      ) {
        this.skippedKeys.delete(key);
      }
    }
  }

  async deleteRoomKeys(roomId: string): Promise<void> {
    for (const key of this.chainKeys.keys()) {
      if (parseRoomEpochKey(key)?.roomId === roomId) {
        this.chainKeys.delete(key);
      }
    }
    for (const key of this.chainIndexes.keys()) {
      if (parseRoomEpochKey(key)?.roomId === roomId) {
        this.chainIndexes.delete(key);
      }
    }
    for (const key of this.skippedKeys.keys()) {
      if (parseRoomEpochKey(key)?.roomId === roomId) {
        this.skippedKeys.delete(key);
      }
    }
  }

  async deleteSkippedMessageKey(id: SkippedKeyId): Promise<void> {
    this.skippedKeys.delete(skippedKeyIdOf(id));
  }

  async getChainKey(id: ChainKeyId): Promise<CryptoKey | null> {
    return this.chainKeys.get(chainKeyIdOf(id))?.chainKey ?? null;
  }

  async getChainState(id: ChainKeyId): Promise<ChainState | null> {
    return this.chainKeys.get(chainKeyIdOf(id)) ?? null;
  }

  async getIdentity(): Promise<IdentityKeyPair | null | SigningIdentity> {
    return this.identity;
  }

  async getNextChainIndex(roomId: string, keyEpoch: number): Promise<null | number> {
    return this.chainIndexes.get(epochIdOf(roomId, keyEpoch)) ?? null;
  }

  async getPinnedKey(userId: number): Promise<null | string> {
    return this.pinnedKeys.get(userId) ?? null;
  }

  async getSkippedMessageKey(id: SkippedKeyId): Promise<CryptoKey | null> {
    return this.skippedKeys.get(skippedKeyIdOf(id)) ?? null;
  }

  async pruneEpochKeys(roomId: string, keepEpoch: number): Promise<void> {
    for (const key of this.chainKeys.keys()) {
      const parsed = parseRoomEpochKey(key);
      if (parsed !== null && parsed.roomId === roomId && parsed.keyEpoch < keepEpoch) {
        this.chainKeys.delete(key);
      }
    }
    for (const key of this.chainIndexes.keys()) {
      const parsed = parseRoomEpochKey(key);
      if (parsed !== null && parsed.roomId === roomId && parsed.keyEpoch < keepEpoch) {
        this.chainIndexes.delete(key);
      }
    }
    for (const key of this.skippedKeys.keys()) {
      const parsed = parseRoomEpochKey(key);
      if (parsed !== null && parsed.roomId === roomId && parsed.keyEpoch < keepEpoch) {
        this.skippedKeys.delete(key);
      }
    }
  }

  async reserveNextChainIndex(roomId: string, keyEpoch: number): Promise<number> {
    const key = epochIdOf(roomId, keyEpoch);
    const next = this.chainIndexes.get(key) ?? 0;
    this.chainIndexes.set(key, next + 1);
    return next;
  }

  async saveChainKey(id: ChainKeyId, key: CryptoKey): Promise<void> {
    this.chainKeys.set(chainKeyIdOf(id), { chainKey: key, envelopeSignature: null, index: 0 });
  }

  async saveChainState(id: ChainKeyId, state: ChainState): Promise<void> {
    this.chainKeys.set(chainKeyIdOf(id), state);
  }

  async saveIdentity(identity: IdentityKeyPair | SigningIdentity): Promise<void> {
    this.identity = identity;
  }

  async saveNextChainIndex(roomId: string, keyEpoch: number, index: number): Promise<void> {
    this.chainIndexes.set(epochIdOf(roomId, keyEpoch), index);
  }

  async savePinnedKey(userId: number, pin: string): Promise<void> {
    this.pinnedKeys.set(userId, pin);
  }

  async saveReceiveChainStep(
    id: ChainKeyId,
    nextState: ChainState,
    skipped: ReadonlyArray<{ readonly id: SkippedKeyId; readonly key: CryptoKey }>,
    maxSkipped: number,
  ): Promise<void> {
    const chainId = chainKeyIdOf(id);
    const existing = this.chainKeys.get(chainId);
    // Never overwrite a cached chain with a different envelope signature or rewind its index (F-01, F-23, F-26).
    if (
      existing !== undefined &&
      (existing.envelopeSignature !== nextState.envelopeSignature ||
        nextState.index <= existing.index)
    ) {
      return;
    }
    this.chainKeys.set(chainId, nextState);
    for (const entry of skipped) {
      this.skippedKeys.set(skippedKeyIdOf(entry.id), entry.key);
    }
    const owned: Array<{ readonly chainIndex: number; readonly rawKey: string }> = [];
    for (const rawKey of this.skippedKeys.keys()) {
      const parsed = parseSkippedKey(rawKey);
      if (
        parsed !== null &&
        parsed.roomId === id.roomId &&
        parsed.keyEpoch === id.keyEpoch &&
        parsed.senderId === id.senderId
      ) {
        owned.push({ chainIndex: parsed.chainIndex, rawKey });
      }
    }
    if (owned.length > maxSkipped) {
      owned.sort((a, b) => a.chainIndex - b.chainIndex);
      const excess = owned.length - maxSkipped;
      for (let i = 0; i < excess; i += 1) {
        const drop = owned[i];
        if (drop) {
          this.skippedKeys.delete(drop.rawKey);
        }
      }
    }
  }

  async saveSendChainStep(id: ChainKeyId, nextState: ChainState): Promise<void> {
    this.chainKeys.set(chainKeyIdOf(id), nextState);
    this.chainIndexes.set(epochIdOf(id.roomId, id.keyEpoch), nextState.index);
  }

  async saveSkippedMessageKeys(
    entries: ReadonlyArray<{ readonly id: SkippedKeyId; readonly key: CryptoKey }>,
  ): Promise<void> {
    for (const { id, key } of entries) {
      this.skippedKeys.set(skippedKeyIdOf(id), key);
    }
  }
}
/* eslint-enable @typescript-eslint/require-await */

/** Database `chat-rsa.keys.<userId>`, one object store per record kind, keyed by string ids. */
export class IndexedDbKeyStore implements KeyStore {
  private database: null | Promise<IDBDatabase> = null;

  constructor(
    private readonly userId: number,
    private readonly factory: IDBFactory = indexedDB,
  ) {}

  async countSkippedMessageKeys(id: ChainKeyId): Promise<number> {
    const database = await this.open();
    const keys = await requestResult(
      database.transaction(SKIPPED_KEYS, 'readonly').objectStore(SKIPPED_KEYS).getAllKeys(),
    );
    let count = 0;
    for (const key of keys) {
      const parsed = parseSenderKey(key);
      if (
        parsed !== null &&
        parsed.roomId === id.roomId &&
        parsed.keyEpoch === id.keyEpoch &&
        parsed.senderId === id.senderId
      ) {
        count += 1;
      }
    }
    return count;
  }

  async deleteChainKey(id: ChainKeyId): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction([CHAIN_KEYS, SKIPPED_KEYS], 'readwrite');
    transaction.objectStore(CHAIN_KEYS).delete(chainKeyIdOf(id));
    const skippedStore = transaction.objectStore(SKIPPED_KEYS);
    const skippedKeys = await requestResult(skippedStore.getAllKeys());
    for (const key of skippedKeys) {
      const parsed = parseSenderKey(key);
      if (
        parsed !== null &&
        parsed.roomId === id.roomId &&
        parsed.keyEpoch === id.keyEpoch &&
        parsed.senderId === id.senderId
      ) {
        skippedStore.delete(key);
      }
    }
    await transactionDone(transaction);
  }

  async deleteRoomKeys(roomId: string): Promise<void> {
    await this.deleteMatchingKeys((parsed) => parsed.roomId === roomId);
  }

  async deleteSkippedMessageKey(id: SkippedKeyId): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(SKIPPED_KEYS, 'readwrite');
    transaction.objectStore(SKIPPED_KEYS).delete(skippedKeyIdOf(id));
    await transactionDone(transaction);
  }

  async getChainKey(id: ChainKeyId): Promise<CryptoKey | null> {
    const state = await this.getChainState(id);
    return state?.chainKey ?? null;
  }

  async getChainState(id: ChainKeyId): Promise<ChainState | null> {
    const value = await this.get(CHAIN_KEYS, chainKeyIdOf(id));
    return toChainState(value);
  }

  async getIdentity(): Promise<IdentityKeyPair | null | SigningIdentity> {
    const value = await this.get(IDENTITY, IDENTITY_ID);
    return isIdentity(value) ? value : null;
  }

  async getNextChainIndex(roomId: string, keyEpoch: number): Promise<null | number> {
    const value = await this.get(CHAIN_INDEXES, epochIdOf(roomId, keyEpoch));
    return typeof value === 'number' ? value : null;
  }

  async getPinnedKey(userId: number): Promise<null | string> {
    const value = await this.get(PINNED_KEYS, String(userId));
    return typeof value === 'string' ? value : null;
  }

  async getSkippedMessageKey(id: SkippedKeyId): Promise<CryptoKey | null> {
    const value = await this.get(SKIPPED_KEYS, skippedKeyIdOf(id));
    return value instanceof CryptoKey ? value : null;
  }

  async pruneEpochKeys(roomId: string, keepEpoch: number): Promise<void> {
    await this.deleteMatchingKeys(
      (parsed) => parsed.roomId === roomId && parsed.keyEpoch < keepEpoch,
    );
  }

  async reserveNextChainIndex(roomId: string, keyEpoch: number): Promise<number> {
    const database = await this.open();
    const key = epochIdOf(roomId, keyEpoch);
    const transaction = database.transaction(CHAIN_INDEXES, 'readwrite');
    const store = transaction.objectStore(CHAIN_INDEXES);
    const current = await requestResult<unknown>(store.get(key));
    const next = typeof current === 'number' ? current : 0;
    store.put(next + 1, key);
    await transactionDone(transaction);
    return next;
  }

  async saveChainKey(id: ChainKeyId, key: CryptoKey): Promise<void> {
    await this.saveChainState(id, { chainKey: key, envelopeSignature: null, index: 0 });
  }

  async saveChainState(id: ChainKeyId, state: ChainState): Promise<void> {
    await this.put(CHAIN_KEYS, chainKeyIdOf(id), state);
  }

  async saveIdentity(identity: IdentityKeyPair | SigningIdentity): Promise<void> {
    const record: Record<string, CryptoKey> = {
      privateKey: identity.privateKey,
      publicKey: identity.publicKey,
    };
    if (hasSigningKeys(identity)) {
      record.signingPrivateKey = identity.signingPrivateKey;
      record.signingPublicKey = identity.signingPublicKey;
    }
    await this.put(IDENTITY, IDENTITY_ID, record);
  }

  async saveNextChainIndex(roomId: string, keyEpoch: number, index: number): Promise<void> {
    await this.put(CHAIN_INDEXES, epochIdOf(roomId, keyEpoch), index);
  }

  async savePinnedKey(userId: number, pin: string): Promise<void> {
    await this.put(PINNED_KEYS, String(userId), pin);
  }

  async saveReceiveChainStep(
    id: ChainKeyId,
    nextState: ChainState,
    skipped: ReadonlyArray<{ readonly id: SkippedKeyId; readonly key: CryptoKey }>,
    maxSkipped: number,
  ): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction([CHAIN_KEYS, SKIPPED_KEYS], 'readwrite');
    const done = transactionDone(transaction);
    const chainStore = transaction.objectStore(CHAIN_KEYS);
    const skippedStore = transaction.objectStore(SKIPPED_KEYS);
    const chainId = chainKeyIdOf(id);
    const [existingRaw, existingSkippedKeys] = await Promise.all([
      requestResult<unknown>(chainStore.get(chainId)),
      requestResult(skippedStore.getAllKeys()),
    ]);
    const existing = toChainState(existingRaw);
    // Never overwrite a cached chain with a different envelope signature or rewind its index (F-01, F-23, F-26).
    if (
      existing !== null &&
      (existing.envelopeSignature !== nextState.envelopeSignature ||
        nextState.index <= existing.index)
    ) {
      await done;
      return;
    }
    chainStore.put(nextState, chainId);
    const owned = new Map<string, number>();
    for (const rawKey of existingSkippedKeys) {
      const parsed = parseSkippedKey(rawKey);
      if (
        typeof rawKey === 'string' &&
        parsed !== null &&
        parsed.roomId === id.roomId &&
        parsed.keyEpoch === id.keyEpoch &&
        parsed.senderId === id.senderId
      ) {
        owned.set(rawKey, parsed.chainIndex);
      }
    }
    for (const entry of skipped) {
      const rawKey = skippedKeyIdOf(entry.id);
      skippedStore.put(entry.key, rawKey);
      owned.set(rawKey, entry.id.chainIndex);
    }
    if (owned.size > maxSkipped) {
      const sorted = [...owned.entries()].toSorted((a, b) => a[1] - b[1]);
      const excess = sorted.length - maxSkipped;
      for (let i = 0; i < excess; i += 1) {
        const drop = sorted[i];
        if (drop) {
          skippedStore.delete(drop[0]);
        }
      }
    }
    await done;
  }

  async saveSendChainStep(id: ChainKeyId, nextState: ChainState): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction([CHAIN_KEYS, CHAIN_INDEXES], 'readwrite');
    transaction.objectStore(CHAIN_KEYS).put(nextState, chainKeyIdOf(id));
    transaction.objectStore(CHAIN_INDEXES).put(nextState.index, epochIdOf(id.roomId, id.keyEpoch));
    await transactionDone(transaction);
  }

  async saveSkippedMessageKeys(
    entries: ReadonlyArray<{ readonly id: SkippedKeyId; readonly key: CryptoKey }>,
  ): Promise<void> {
    if (entries.length === 0) {
      return;
    }
    const database = await this.open();
    const transaction = database.transaction(SKIPPED_KEYS, 'readwrite');
    const store = transaction.objectStore(SKIPPED_KEYS);
    for (const { id, key } of entries) {
      store.put(key, skippedKeyIdOf(id));
    }
    await transactionDone(transaction);
  }

  private async deleteMatchingKeys(
    predicate: (parsed: { readonly keyEpoch: number; readonly roomId: string }) => boolean,
  ): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(
      [CHAIN_KEYS, CHAIN_INDEXES, SKIPPED_KEYS],
      'readwrite',
    );
    const chainKeysStore = transaction.objectStore(CHAIN_KEYS);
    const chainIndexesStore = transaction.objectStore(CHAIN_INDEXES);
    const skippedKeysStore = transaction.objectStore(SKIPPED_KEYS);
    const [chainKeyIds, chainIndexIds, skippedKeyIds] = await Promise.all([
      requestResult(chainKeysStore.getAllKeys()),
      requestResult(chainIndexesStore.getAllKeys()),
      requestResult(skippedKeysStore.getAllKeys()),
    ]);
    for (const key of chainKeyIds) {
      const parsed = parseRoomEpochKey(key);
      if (parsed !== null && predicate(parsed)) {
        chainKeysStore.delete(key);
      }
    }
    for (const key of chainIndexIds) {
      const parsed = parseRoomEpochKey(key);
      if (parsed !== null && predicate(parsed)) {
        chainIndexesStore.delete(key);
      }
    }
    for (const key of skippedKeyIds) {
      const parsed = parseRoomEpochKey(key);
      if (parsed !== null && predicate(parsed)) {
        skippedKeysStore.delete(key);
      }
    }
    await transactionDone(transaction);
  }

  private async get(store: string, key: string): Promise<unknown> {
    const database = await this.open();
    return requestResult(database.transaction(store, 'readonly').objectStore(store).get(key));
  }

  private async open(): Promise<IDBDatabase> {
    this.database ??= openDatabase(this.factory, keyDatabaseName(this.userId));
    return this.database;
  }

  private async put(store: string, key: string, value: unknown): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(store, 'readwrite');
    transaction.objectStore(store).put(value, key);
    await transactionDone(transaction);
  }
}

function chainKeyIdOf({ keyEpoch, roomId, senderId }: ChainKeyId): string {
  return JSON.stringify([roomId, keyEpoch, senderId]);
}

function epochIdOf(roomId: string, keyEpoch: number): string {
  return JSON.stringify([roomId, keyEpoch]);
}

/**
 * A version 2 record (the X25519 pair) or a version 3 record (both pairs). A record with only half
 * of a pair is refused.
 */
function isIdentity(value: unknown): value is IdentityKeyPair | SigningIdentity {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('privateKey' in value) ||
    !('publicKey' in value) ||
    !(value.privateKey instanceof CryptoKey) ||
    !(value.publicKey instanceof CryptoKey)
  ) {
    return false;
  }
  const hasSigningPrivate = 'signingPrivateKey' in value;
  const hasSigningPublic = 'signingPublicKey' in value;
  if (!hasSigningPrivate && !hasSigningPublic) {
    return true;
  }
  return (
    hasSigningPrivate &&
    hasSigningPublic &&
    value.signingPrivateKey instanceof CryptoKey &&
    value.signingPublicKey instanceof CryptoKey
  );
}

async function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  const request = factory.open(name, KEY_DATABASE_VERSION);
  request.addEventListener('upgradeneeded', () => {
    upgradeKeyDatabase(request.result);
  });
  return requestResult(request);
}

function parseRoomEpochKey(
  key: unknown,
): null | { readonly keyEpoch: number; readonly roomId: string } {
  if (typeof key !== 'string') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length >= 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'number'
    ) {
      return { keyEpoch: parsed[1], roomId: parsed[0] };
    }
    return null;
  } catch {
    return null;
  }
}

function parseSenderKey(key: unknown): ChainKeyId | null {
  if (typeof key !== 'string') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length >= 3 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'number' &&
      typeof parsed[2] === 'number'
    ) {
      return { keyEpoch: parsed[1], roomId: parsed[0], senderId: parsed[2] };
    }
    return null;
  } catch {
    return null;
  }
}

function parseSkippedKey(key: unknown): null | SkippedKeyId {
  if (typeof key !== 'string') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length >= 4 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'number' &&
      typeof parsed[2] === 'number' &&
      typeof parsed[3] === 'number'
    ) {
      return {
        chainIndex: parsed[3],
        keyEpoch: parsed[1],
        roomId: parsed[0],
        senderId: parsed[2],
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => {
      resolve(request.result);
    });
    request.addEventListener('error', () => {
      reject(request.error ?? new Error('IndexedDB request failed'));
    });
  });
}

function skippedKeyIdOf({ chainIndex, keyEpoch, roomId, senderId }: SkippedKeyId): string {
  return JSON.stringify([roomId, keyEpoch, senderId, chainIndex]);
}

function toChainState(value: unknown): ChainState | null {
  if (value instanceof CryptoKey) {
    return { chainKey: value, envelopeSignature: null, index: 0 };
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    'chainKey' in value &&
    'index' in value &&
    value.chainKey instanceof CryptoKey &&
    typeof value.index === 'number'
  ) {
    const envelopeSignature =
      'envelopeSignature' in value && typeof value.envelopeSignature === 'string'
        ? value.envelopeSignature
        : null;
    return { chainKey: value.chainKey, envelopeSignature, index: value.index };
  }
  return null;
}

async function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.addEventListener('complete', () => {
      resolve();
    });
    transaction.addEventListener('abort', () => {
      reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    });
    transaction.addEventListener('error', () => {
      reject(transaction.error ?? new Error('IndexedDB transaction failed'));
    });
  });
}
