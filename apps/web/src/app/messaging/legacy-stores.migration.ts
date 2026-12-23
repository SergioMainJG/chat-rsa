import { requestResult, transactionDone } from './indexed-db';

/**
 * One-time move of the Bun app's per-user stores into the Angular ones (S9 F5):
 * `chat-rsa.messages.<userId>` (decrypted plaintext) and `chat-rsa.outbox.<userId>` (queued
 * messages). Records are copied into the target database, then the legacy database is deleted, so
 * plaintext never stays twice on the device. A record already in the target is kept as it is. A
 * failure before the copy commits leaves the legacy database for the next start; a second run finds
 * nothing left and does nothing. A deletion another tab blocks (the Bun app still open) is not
 * waited for: the copies are in place, the browser finishes the deletion once that tab closes, and
 * a later start that still finds the database copies (keeping what is stored) and deletes it again.
 * The key database `chat-rsa.keys.<userId>` (v4) is shared with the Angular app and is never
 * touched here.
 */

export const LEGACY_MESSAGE_DATABASE = 'chat-rsa.messages';
export const LEGACY_OUTBOX_DATABASE = 'chat-rsa.outbox';

const LEGACY_MESSAGE_STORE = 'messages';
const LEGACY_OUTBOX_STORE = 'items';

/** A legacy plaintext carrying the whole F-22 binding; anything else is not migrated. */
export type MigratedPlaintext = {
  readonly createdAt: string;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly roomId: string;
  readonly senderId: number;
  readonly text: string;
};

/** A legacy queued message, mapped to the Angular outbox entry shape (still pending). */
export type MigratedOutboxEntry = {
  readonly createdAt: string;
  readonly idempotencyKey: string;
  readonly roomId: string;
  readonly status: 'pending';
  readonly text: string;
};

/** Copies `chat-rsa.messages.<userId>` into `target`'s `storeName` (keyPath `id`), then deletes it. */
export async function migrateLegacyMessages(
  factory: IDBFactory,
  userId: number,
  target: IDBDatabase,
  storeName: string,
): Promise<void> {
  await migrate(factory, `${LEGACY_MESSAGE_DATABASE}.${userId}`, LEGACY_MESSAGE_STORE, {
    keyOf: (record: MigratedPlaintext) => record.id,
    parse: toMigratedPlaintext,
    storeName,
    target,
  });
}

/**
 * Copies `chat-rsa.outbox.<userId>` into `target`'s `storeName` (keyPath `idempotencyKey`), then
 * deletes it.
 */
export async function migrateLegacyOutbox(
  factory: IDBFactory,
  userId: number,
  target: IDBDatabase,
  storeName: string,
): Promise<void> {
  await migrate(factory, `${LEGACY_OUTBOX_DATABASE}.${userId}`, LEGACY_OUTBOX_STORE, {
    keyOf: (entry: MigratedOutboxEntry) => entry.idempotencyKey,
    parse: toMigratedOutboxEntry,
    storeName,
    target,
  });
}

async function databaseExists(factory: IDBFactory, name: string): Promise<boolean> {
  if (typeof factory.databases !== 'function') {
    // Without a listing the legacy database cannot be found without creating it: keep it.
    return false;
  }
  const listed = await factory.databases();
  return listed.some((info) => info.name === name);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

async function migrate<T>(
  factory: IDBFactory,
  legacyName: string,
  legacyStore: string,
  into: {
    readonly keyOf: (record: T) => string;
    readonly parse: (value: unknown) => null | T;
    readonly storeName: string;
    readonly target: IDBDatabase;
  },
): Promise<void> {
  // `open` would create a missing database, so only an existing one is opened (idempotent).
  if (!(await databaseExists(factory, legacyName))) {
    return;
  }
  const legacy = await requestResult(factory.open(legacyName));
  let rows: unknown[] = [];
  try {
    if (legacy.objectStoreNames.contains(legacyStore)) {
      const read = legacy.transaction(legacyStore, 'readonly').objectStore(legacyStore).getAll();
      rows = await requestResult<unknown[]>(read);
    }
  } finally {
    legacy.close();
  }

  const records = rows.map((row) => into.parse(row)).filter((record) => record !== null);
  if (records.length > 0) {
    const tx = into.target.transaction(into.storeName, 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore(into.storeName);
    const keys = await requestResult<IDBValidKey[]>(store.getAllKeys());
    const existing = new Set(keys.filter((key) => typeof key === 'string'));
    for (const record of records) {
      if (!existing.has(into.keyOf(record))) {
        store.put(record);
      }
    }
    await done;
  }
  await deleteUnlessBlocked(factory, legacyName);
}

/**
 * Deletes `name`, settling at `blocked` too: an open connection in another tab must not stall the
 * chat's session setup. The browser keeps the request queued and deletes the database once that tab
 * closes it.
 */
async function deleteUnlessBlocked(factory: IDBFactory, name: string): Promise<void> {
  const request = factory.deleteDatabase(name);
  await new Promise<void>((resolve, reject) => {
    request.addEventListener('success', () => {
      resolve();
    });
    request.addEventListener('blocked', () => {
      resolve();
    });
    request.addEventListener('error', () => {
      reject(request.error ?? new Error('IndexedDB deletion failed'));
    });
  });
}

function toMigratedOutboxEntry(value: unknown): MigratedOutboxEntry | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const row: Readonly<Record<string, unknown>> = { ...value };
  const { idempotencyKey, queuedAt, roomId, text } = row;
  if (
    !isNonEmptyString(idempotencyKey) ||
    !isNonEmptyString(queuedAt) ||
    !isNonEmptyString(roomId) ||
    typeof text !== 'string'
  ) {
    return null;
  }
  return { createdAt: queuedAt, idempotencyKey, roomId, status: 'pending', text };
}

function toMigratedPlaintext(value: unknown): MigratedPlaintext | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const row: Readonly<Record<string, unknown>> = { ...value };
  const { createdAt, id, idempotencyKey, roomId, senderId, text } = row;
  if (
    !isNonEmptyString(id) ||
    typeof senderId !== 'number' ||
    !Number.isInteger(senderId) ||
    !isNonEmptyString(roomId) ||
    !isNonEmptyString(createdAt) ||
    !isNonEmptyString(idempotencyKey) ||
    typeof text !== 'string'
  ) {
    return null;
  }
  return { createdAt, id, idempotencyKey, roomId, senderId, text };
}
