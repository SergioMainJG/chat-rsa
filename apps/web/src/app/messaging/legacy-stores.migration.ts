import type { MessagingLogger } from './messaging-logger';

import { requestResult, transactionDone } from './indexed-db';

/**
 * One-time move of the Bun app's per-user stores into the Angular ones (S9 F5):
 * `chat-rsa.messages.<userId>` (decrypted plaintext) and `chat-rsa.outbox.<userId>` (queued
 * messages). Records are copied into the target database, then the legacy database is deleted, so
 * plaintext never stays twice on the device. A record already in the target is kept as it is.
 * `createdAt` is stored as the API sends it (`Date#toISOString()`), so a migrated message matches
 * the F-22 binding of the message the API delivers (S9 R18). When any row cannot be migrated (part
 * of its binding or its queue time is missing or unreadable), the rows that can are copied, the
 * legacy database is kept and a warning without content is logged (S9 R19); the rows already copied
 * are then deleted from it, so only the unmigratable rows stay and a later start never brings back
 * an entry that was sent or a plaintext that was removed meanwhile (S9 R23). That deletion is best
 * effort: when it fails, a warning without content is logged, the database is still reported as
 * kept and the next start deletes those rows again. A failure before the copy commits leaves the
 * legacy database for the next start; a second run after a deletion finds nothing left and does
 * nothing. A deletion another tab blocks (the Bun app still open) is not waited for: the copies are
 * in place and the browser finishes the deletion once that tab closes. While it is pending, a later
 * start in the same tab skips that database instead of opening it, since a browser would queue the
 * open behind the deletion; a deletion that fails late is logged and the next start tries again (S9
 * R24). The key database `chat-rsa.keys.<userId>` (v4) is shared with the Angular app and is never
 * touched here.
 */

export const LEGACY_MESSAGE_DATABASE = 'chat-rsa.messages';
export const LEGACY_OUTBOX_DATABASE = 'chat-rsa.outbox';

const LEGACY_MESSAGE_STORE = 'messages';
const LEGACY_OUTBOX_STORE = 'items';

/** Legacy databases whose deletion this tab requested and that are still pending, per factory. */
const pendingDeletes = new WeakMap<IDBFactory, Set<string>>();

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
  logger: MessagingLogger,
): Promise<void> {
  await migrate(factory, `${LEGACY_MESSAGE_DATABASE}.${userId}`, LEGACY_MESSAGE_STORE, {
    keyOf: (record: MigratedPlaintext) => record.id,
    logger,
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
  logger: MessagingLogger,
): Promise<void> {
  await migrate(factory, `${LEGACY_OUTBOX_DATABASE}.${userId}`, LEGACY_OUTBOX_STORE, {
    keyOf: (entry: MigratedOutboxEntry) => entry.idempotencyKey,
    logger,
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

async function deleteRows(
  database: IDBDatabase,
  storeName: string,
  keys: readonly IDBValidKey[],
): Promise<void> {
  const tx = database.transaction(storeName, 'readwrite');
  const done = transactionDone(tx);
  const store = tx.objectStore(storeName);
  for (const key of keys) {
    store.delete(key);
  }
  await done;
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
    readonly logger: MessagingLogger;
    readonly parse: (value: unknown) => null | T;
    readonly storeName: string;
    readonly target: IDBDatabase;
  },
): Promise<void> {
  // An open would wait behind this tab's own pending deletion: the copies are already in place.
  if (pendingDeletes.get(factory)?.has(legacyName) === true) {
    return;
  }
  // `open` would create a missing database, so only an existing one is opened (idempotent).
  if (!(await databaseExists(factory, legacyName))) {
    return;
  }
  const legacy = await requestResult(factory.open(legacyName));
  let kept = false;
  try {
    let rows: unknown[] = [];
    let rowKeys: IDBValidKey[] = [];
    if (legacy.objectStoreNames.contains(legacyStore)) {
      const store = legacy.transaction(legacyStore, 'readonly').objectStore(legacyStore);
      [rows, rowKeys] = await Promise.all([
        requestResult<unknown[]>(store.getAll()),
        requestResult<IDBValidKey[]>(store.getAllKeys()),
      ]);
    }

    const parsed = rows.map((row, index) => ({ key: rowKeys[index], record: into.parse(row) }));
    const records = parsed.map(({ record }) => record).filter((record) => record !== null);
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
    const unmigrated = rows.length - records.length;
    if (unmigrated > 0) {
      // Deleting now would lose those rows for good: keep the database for a later fix (S9 R19),
      // but without the rows already copied, so a later start cannot copy them back (S9 R23).
      kept = true;
      const migratedKeys = parsed.filter(({ record }) => record !== null).map(({ key }) => key);
      if (migratedKeys.length > 0) {
        await deleteRows(legacy, legacyStore, migratedKeys).catch(() => {
          // The copies are in place, and the next start deletes these rows again.
          into.logger.warn(
            `Could not remove migrated rows from legacy IndexedDB database ${legacyName}`,
          );
        });
      }
      into.logger.warn(
        `Kept legacy IndexedDB database ${legacyName}: ${unmigrated} of ${rows.length} rows could not be migrated`,
      );
    }
  } finally {
    legacy.close();
  }
  if (!kept) {
    await deleteUnlessBlocked(factory, legacyName, into.logger);
  }
}

/**
 * Deletes `name`, settling at `blocked` too: an open connection in another tab must not stall the
 * chat's session setup. The browser keeps the request queued and deletes the database once that tab
 * closes it. Until the request settles, the name is pending for this tab (S9 R24); an error, even
 * one after `blocked`, is logged without content.
 */
async function deleteUnlessBlocked(
  factory: IDBFactory,
  name: string,
  logger: MessagingLogger,
): Promise<void> {
  const pending = pendingDeletes.get(factory) ?? new Set<string>();
  pendingDeletes.set(factory, pending);
  pending.add(name);
  const request = factory.deleteDatabase(name);
  await new Promise<void>((resolve, reject) => {
    request.addEventListener('success', () => {
      pending.delete(name);
      resolve();
    });
    request.addEventListener('blocked', () => {
      resolve();
    });
    request.addEventListener('error', () => {
      pending.delete(name);
      logger.warn(`Could not delete legacy IndexedDB database ${name}`);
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
  const createdAt = toIsoTime(queuedAt);
  if (
    !isNonEmptyString(idempotencyKey) ||
    createdAt === null ||
    !isNonEmptyString(roomId) ||
    typeof text !== 'string'
  ) {
    return null;
  }
  return { createdAt, idempotencyKey, roomId, status: 'pending', text };
}

function toMigratedPlaintext(value: unknown): MigratedPlaintext | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const row: Readonly<Record<string, unknown>> = { ...value };
  const { id, idempotencyKey, roomId, senderId, text } = row;
  const createdAt = toIsoTime(row['createdAt']);
  if (
    !isNonEmptyString(id) ||
    typeof senderId !== 'number' ||
    !Number.isInteger(senderId) ||
    !isNonEmptyString(roomId) ||
    createdAt === null ||
    !isNonEmptyString(idempotencyKey) ||
    typeof text !== 'string'
  ) {
    return null;
  }
  return { createdAt, id, idempotencyKey, roomId, senderId, text };
}

/**
 * A legacy time (an ISO 8601 string in any offset, a `Date` or epoch milliseconds) in the API's
 * `Date#toISOString()` form, or null when it does not name a valid instant.
 */
function toIsoTime(value: unknown): null | string {
  if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) {
    return null;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return null;
  }
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}
