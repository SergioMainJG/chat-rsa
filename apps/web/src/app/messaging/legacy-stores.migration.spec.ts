import type { IdentityKeyView } from '@chat-rsa/contracts/messaging';

import { Injector, runInInjectionContext } from '@angular/core';

import { createFakeIndexedDb, type FakeDatabaseSeed } from '../testing/fake-indexed-db';
import { ChatCryptoService } from './chat-crypto.service';
import { ChatOutboxService } from './chat-outbox.service';
import { INDEXED_DB } from './indexed-db';
import { MessagingApiService } from './messaging-api.service';
import { MESSAGING_LOGGER } from './messaging-logger';

const ROOM = '11111111-1111-4111-8111-111111111111';

const complete = {
  createdAt: '2026-01-01T00:00:00.000Z',
  id: '0190a000-0000-7000-8000-000000000001',
  idempotencyKey: 'f0000000-0000-4000-8000-000000000001',
  roomId: ROOM,
  senderId: 1,
  text: 'hola legado',
};

const legacyFormat = {
  ...complete,
  createdAt: '2026-01-01T03:00:01+03:00',
  id: '0190a000-0000-7000-8000-000000000006',
  idempotencyKey: 'f0000000-0000-4000-8000-000000000006',
  text: 'hola con desfase',
};

/** `legacyFormat` as the new store keeps it: `createdAt` as the API sends it. */
const migratedLegacyFormat = { ...legacyFormat, createdAt: '2026-01-01T00:00:01.000Z' };

/** Rows the migration cannot carry over: each misses part of the F-22 binding or its queue time. */
const unmigratableMessages = [
  // Before F-22 a record could miss its idempotency key.
  { ...complete, id: '0190a000-0000-7000-8000-000000000002', idempotencyKey: undefined, text: 'hola sin clave' },
  { ...complete, createdAt: undefined, id: '0190a000-0000-7000-8000-000000000003', text: 'hola sin fecha' },
  { ...complete, createdAt: 'ayer', id: '0190a000-0000-7000-8000-000000000007', text: 'hola fecha rota' },
  { ...complete, id: '0190a000-0000-7000-8000-000000000004', senderId: undefined, text: 'hola sin remitente' },
  { ...complete, id: '0190a000-0000-7000-8000-000000000005', roomId: undefined, text: 'hola sin sala' },
];

/** A queued legacy message without its queue time (the second row of the legacy outbox). */
const unmigratableOutboxRow = {
  idempotencyKey: 'f0000000-0000-4000-8000-0000000000a2',
  roomId: ROOM,
  seq: 2,
  text: 'sin fecha',
};

/** The Bun app's databases for user 2: plaintext, outbox and the (shared) key database. */
function legacySeed(): Record<string, FakeDatabaseSeed> {
  return {
    'chat-rsa.keys.2': {
      stores: { pinnedKeys: { keyPath: 'userId', records: [{ pin: 'pinned', userId: 1 }] } },
      version: 4,
    },
    'chat-rsa.messages.2': {
      stores: {
        messages: {
          keyPath: 'id',
          records: [
            complete,
            // The Bun app wrote `Date#toISOString()`; an offset form of the same instant is normalized to it.
            legacyFormat,
          ],
        },
      },
      version: 1,
    },
    'chat-rsa.outbox.2': {
      stores: {
        items: {
          autoIncrement: true,
          keyPath: 'seq',
          records: [
            {
              idempotencyKey: 'f0000000-0000-4000-8000-0000000000a1',
              queuedAt: '2026-01-02T00:00:00.000Z',
              roomId: ROOM,
              text: 'pendiente',
            },
          ],
        },
      },
      version: 1,
    },
  };
}

/** `legacySeed` plus rows that cannot be migrated, in both legacy databases. */
function seedWithUnmigratableRows(): Record<string, FakeDatabaseSeed> {
  return {
    ...legacySeed(),
    'chat-rsa.messages.2': {
      stores: { messages: { keyPath: 'id', records: [complete, legacyFormat, ...unmigratableMessages] } },
      version: 1,
    },
    'chat-rsa.outbox.2': {
      stores: {
        items: {
          autoIncrement: true,
          keyPath: 'seq',
          records: [
            {
              idempotencyKey: 'f0000000-0000-4000-8000-0000000000a1',
              queuedAt: '2026-01-02T00:00:00.000Z',
              roomId: ROOM,
              text: 'pendiente',
            },
            unmigratableOutboxRow,
          ],
        },
      },
      version: 1,
    },
  };
}

function services(
  factory: IDBFactory,
  warnings: string[] = [],
): { crypto: ChatCryptoService; outbox: ChatOutboxService } {
  const identities = new Map<number, IdentityKeyView>();
  const api: Partial<MessagingApiService> = {
    publishIdentityKey: async (payload) => {
      const view = { ...payload, userId: 2 };
      identities.set(2, view);
      return view;
    },
  };
  const injector = Injector.create({
    providers: [
      { provide: MessagingApiService, useValue: api },
      { provide: INDEXED_DB, useValue: factory },
      { provide: MESSAGING_LOGGER, useValue: { warn: (message: string) => warnings.push(message) } },
    ],
  });
  return runInInjectionContext(injector, () => ({
    crypto: new ChatCryptoService(),
    outbox: new ChatOutboxService(),
  }));
}

describe('legacy IndexedDB stores (S9 F5)', () => {
  it('moves complete plaintext records and queued messages into the new stores, then deletes the legacy databases', async () => {
    const idb = createFakeIndexedDb(legacySeed());
    const warnings: string[] = [];
    const { crypto, outbox } = services(idb.factory, warnings);

    await crypto.ensureSession(2);
    await outbox.init(2);
    expect(warnings).toEqual([]);

    expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toEqual([complete, migratedLegacyFormat]);
    expect(crypto.searchLocalPlaintexts('hola')).toEqual([migratedLegacyFormat, complete]);
    expect(
      crypto.getCachedPlaintext({
        ...complete,
        authTag: '',
        chainIndex: 0,
        ciphertext: '',
        iv: '',
        keyEpoch: 1,
        signature: '',
      }),
    ).toBe('hola legado');

    const migratedEntry = {
      createdAt: '2026-01-02T00:00:00.000Z',
      idempotencyKey: 'f0000000-0000-4000-8000-0000000000a1',
      roomId: ROOM,
      status: 'pending',
      text: 'pendiente',
    };
    expect(outbox.entries()).toEqual([migratedEntry]);
    expect(idb.records('komwasai-outbox-2', 'outbox')).toEqual([migratedEntry]);

    expect(idb.deleted).toEqual(['chat-rsa.messages.2', 'chat-rsa.outbox.2']);
    expect(idb.names()).not.toContain('chat-rsa.messages.2');
    expect(idb.names()).not.toContain('chat-rsa.outbox.2');
    // The key database (v4) is shared with the Angular app: never deleted nor changed.
    expect(idb.names()).toContain('chat-rsa.keys.2');
    expect(idb.records('chat-rsa.keys.2', 'pinnedKeys')).toEqual([{ pin: 'pinned', userId: 1 }]);
  });

  it('is idempotent: a second start finds nothing to migrate and keeps what is stored', async () => {
    const idb = createFakeIndexedDb(legacySeed());
    const first = services(idb.factory);
    await first.crypto.ensureSession(2);
    await first.outbox.init(2);
    const plaintexts = idb.records('komwasai-plaintexts-2', 'plaintexts');
    const queued = idb.records('komwasai-outbox-2', 'outbox');

    const second = services(idb.factory);
    await expect(second.crypto.ensureSession(2)).resolves.toBeDefined();
    await expect(second.outbox.init(2)).resolves.toBeUndefined();

    expect(idb.deleted).toEqual(['chat-rsa.messages.2', 'chat-rsa.outbox.2']);
    expect(idb.names()).not.toContain('chat-rsa.messages.2');
    expect(idb.names()).not.toContain('chat-rsa.outbox.2');
    expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toEqual(plaintexts);
    expect(idb.records('komwasai-outbox-2', 'outbox')).toEqual(queued);
    expect(second.crypto.searchLocalPlaintexts('hola')).toEqual([migratedLegacyFormat, complete]);
    expect(second.outbox.entries()).toHaveLength(1);
  });

  it('does not wait on a deletion another tab blocks, and deletes the legacy databases on a later load', async () => {
    const idb = createFakeIndexedDb(legacySeed());
    // A tab of the Bun app still has both legacy databases open.
    idb.blockedDeletes.add('chat-rsa.messages.2');
    idb.blockedDeletes.add('chat-rsa.outbox.2');
    const first = services(idb.factory);

    const deadline = new Promise<'stalled'>((resolve) => {
      setTimeout(() => {
        resolve('stalled');
      }, 1000);
    });
    const setup = Promise.all([first.crypto.ensureSession(2), first.outbox.init(2)]).then(() => 'ready' as const);
    expect(await Promise.race([setup, deadline])).toBe('ready');

    // The copies are in place, so the chat works while the legacy databases wait for their deletion.
    expect(first.crypto.searchLocalPlaintexts('hola')).toEqual([migratedLegacyFormat, complete]);
    expect(first.outbox.entries()).toHaveLength(1);
    expect(idb.deleted).toEqual(['chat-rsa.messages.2', 'chat-rsa.outbox.2']);
    expect(idb.names()).toContain('chat-rsa.messages.2');

    // The other tab closed: the queued deletions complete, and never touch the key database.
    idb.unblockDeletes();
    const second = services(idb.factory);
    await second.crypto.ensureSession(2);
    await second.outbox.init(2);
    expect(idb.names()).not.toContain('chat-rsa.messages.2');
    expect(idb.names()).not.toContain('chat-rsa.outbox.2');
    expect(idb.deleted.filter((name) => name.startsWith('chat-rsa.keys'))).toEqual([]);
    expect(idb.records('chat-rsa.keys.2', 'pinnedKeys')).toEqual([{ pin: 'pinned', userId: 1 }]);
    expect(second.crypto.searchLocalPlaintexts('hola')).toEqual([migratedLegacyFormat, complete]);
    expect(second.outbox.entries()).toHaveLength(1);
  });

  it('keeps a record already in the new store instead of the legacy copy with the same id', async () => {
    const idb = createFakeIndexedDb({
      ...legacySeed(),
      'komwasai-plaintexts-2': {
        stores: { plaintexts: { keyPath: 'id', records: [{ ...complete, text: 'ya migrado' }] } },
        version: 1,
      },
    });
    const { crypto } = services(idb.factory);
    await crypto.ensureSession(2);
    expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toEqual([
      { ...complete, text: 'ya migrado' },
      migratedLegacyFormat,
    ]);
    expect(idb.deleted).toEqual(['chat-rsa.messages.2']);
  });

  it('stores createdAt as the API sends it and keeps the idempotency key, so a migrated message hits the F1 cache (S9 R18)', async () => {
    const idb = createFakeIndexedDb(legacySeed());
    // No key, roster or envelope API: a message that misses the cache cannot be decrypted at all.
    const { crypto } = services(idb.factory);
    await crypto.ensureSession(2);

    const fromApi = {
      ...legacyFormat,
      authTag: '',
      chainIndex: 0,
      ciphertext: '',
      createdAt: new Date('2026-01-01T00:00:01Z').toISOString(),
      iv: '',
      keyEpoch: 1,
      signature: '',
    };
    expect(crypto.getCachedPlaintext(fromApi)).toBe('hola con desfase');
    await expect(crypto.decryptMessage(fromApi, 2, [1, 2])).resolves.toBe('hola con desfase');
  });

  it('migrates the rows it can, keeps both legacy databases and logs when any row cannot be migrated (S9 R19)', async () => {
    const idb = createFakeIndexedDb(seedWithUnmigratableRows());
    const warnings: string[] = [];
    const { crypto, outbox } = services(idb.factory, warnings);

    await crypto.ensureSession(2);
    await outbox.init(2);

    expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toEqual([complete, migratedLegacyFormat]);
    expect(outbox.entries()).toEqual([
      {
        createdAt: '2026-01-02T00:00:00.000Z',
        idempotencyKey: 'f0000000-0000-4000-8000-0000000000a1',
        roomId: ROOM,
        status: 'pending',
        text: 'pendiente',
      },
    ]);
    expect(idb.deleted).toEqual([]);
    expect(idb.names()).toEqual(expect.arrayContaining(['chat-rsa.messages.2', 'chat-rsa.outbox.2']));
    // Only the rows that could not be migrated stay in the kept databases (S9 R23).
    expect(idb.records('chat-rsa.messages.2', 'messages')).toEqual(unmigratableMessages);
    expect(idb.records('chat-rsa.outbox.2', 'items')).toEqual([unmigratableOutboxRow]);
    expect(warnings).toEqual([
      'Kept legacy IndexedDB database chat-rsa.messages.2: 5 of 7 rows could not be migrated',
      'Kept legacy IndexedDB database chat-rsa.outbox.2: 1 of 2 rows could not be migrated',
    ]);
    // No plaintext reaches the log.
    for (const text of ['hola', 'sin', 'pendiente', 'fecha']) {
      expect(warnings.join('\n')).not.toContain(text);
    }
  });

  it('a second start after keeping the legacy databases never brings back a sent entry or a removed plaintext (S9 R23)', async () => {
    const idb = createFakeIndexedDb(seedWithUnmigratableRows());
    const first = services(idb.factory);
    await first.crypto.ensureSession(2);
    await first.outbox.init(2);
    expect(first.outbox.entries()).toHaveLength(1);

    // The queued message is acknowledged, and the migrated plaintext is removed from the new store.
    await first.outbox.markSent('f0000000-0000-4000-8000-0000000000a1');
    const plaintexts = await new Promise<IDBDatabase>((resolve) => {
      const request = idb.factory.open('komwasai-plaintexts-2', 1);
      request.addEventListener('success', () => {
        resolve(request.result);
      });
    });
    const removal = plaintexts.transaction('plaintexts', 'readwrite');
    removal.objectStore('plaintexts').delete(complete.id);
    await new Promise((resolve) => {
      removal.addEventListener('complete', resolve);
    });
    expect(idb.records('komwasai-outbox-2', 'outbox')).toEqual([]);
    expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toEqual([migratedLegacyFormat]);

    const warnings: string[] = [];
    const second = services(idb.factory, warnings);
    await second.crypto.ensureSession(2);
    await second.outbox.init(2);

    expect(second.outbox.entries()).toEqual([]);
    expect(idb.records('komwasai-outbox-2', 'outbox')).toEqual([]);
    expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toEqual([migratedLegacyFormat]);
    expect(second.crypto.searchLocalPlaintexts('hola')).toEqual([migratedLegacyFormat]);
    expect(idb.records('chat-rsa.messages.2', 'messages')).toEqual(unmigratableMessages);
    expect(idb.records('chat-rsa.outbox.2', 'items')).toEqual([unmigratableOutboxRow]);
    expect(idb.deleted).toEqual([]);
    expect(warnings).toEqual([
      'Kept legacy IndexedDB database chat-rsa.messages.2: 5 of 5 rows could not be migrated',
      'Kept legacy IndexedDB database chat-rsa.outbox.2: 1 of 1 rows could not be migrated',
    ]);
  });

  it('still logs the kept databases when pruning the migrated legacy rows fails, and prunes them on the next start (S9 R23)', async () => {
    const idb = createFakeIndexedDb(seedWithUnmigratableRows());
    const legacyMessages = idb.records('chat-rsa.messages.2', 'messages');
    const legacyOutbox = idb.records('chat-rsa.outbox.2', 'items');
    idb.failedWrites.add('chat-rsa.messages.2');
    idb.failedWrites.add('chat-rsa.outbox.2');
    const warnings: string[] = [];
    const first = services(idb.factory, warnings);

    await first.crypto.ensureSession(2);
    await first.outbox.init(2);

    expect(idb.records('komwasai-plaintexts-2', 'plaintexts')).toEqual([complete, migratedLegacyFormat]);
    expect(first.outbox.entries()).toHaveLength(1);
    expect(idb.records('chat-rsa.messages.2', 'messages')).toEqual(legacyMessages);
    expect(idb.records('chat-rsa.outbox.2', 'items')).toEqual(legacyOutbox);
    expect(idb.deleted).toEqual([]);
    expect(warnings).toEqual([
      'Could not remove migrated rows from legacy IndexedDB database chat-rsa.messages.2',
      'Kept legacy IndexedDB database chat-rsa.messages.2: 5 of 7 rows could not be migrated',
      'Could not remove migrated rows from legacy IndexedDB database chat-rsa.outbox.2',
      'Kept legacy IndexedDB database chat-rsa.outbox.2: 1 of 2 rows could not be migrated',
    ]);
    for (const text of ['hola', 'sin', 'pendiente', 'fecha']) {
      expect(warnings.join('\n')).not.toContain(text);
    }

    idb.failedWrites.clear();
    const again: string[] = [];
    const second = services(idb.factory, again);
    await second.crypto.ensureSession(2);
    await second.outbox.init(2);

    expect(idb.records('chat-rsa.messages.2', 'messages')).toEqual(unmigratableMessages);
    expect(idb.records('chat-rsa.outbox.2', 'items')).toEqual([unmigratableOutboxRow]);
    expect(again).toEqual([
      'Kept legacy IndexedDB database chat-rsa.messages.2: 5 of 7 rows could not be migrated',
      'Kept legacy IndexedDB database chat-rsa.outbox.2: 1 of 2 rows could not be migrated',
    ]);
  });

  it('a later start in the same tab does not wait behind a blocked deletion, and logs a late deletion error (S9 R24)', async () => {
    const idb = createFakeIndexedDb(legacySeed());
    idb.blockedDeletes.add('chat-rsa.messages.2');
    idb.blockedDeletes.add('chat-rsa.outbox.2');
    const warnings: string[] = [];
    const { crypto, outbox } = services(idb.factory, warnings);
    await crypto.ensureSession(2);
    await outbox.init(2);
    expect(idb.deleted).toEqual(['chat-rsa.messages.2', 'chat-rsa.outbox.2']);

    // Sign out and in again in the same tab while both deletions are still pending.
    crypto.reset();
    outbox.reset();
    const deadline = new Promise<'stalled'>((resolve) => {
      setTimeout(() => {
        resolve('stalled');
      }, 1000);
    });
    const again = Promise.all([crypto.ensureSession(2), outbox.init(2)]).then(() => 'ready' as const);
    expect(await Promise.race([again, deadline])).toBe('ready');
    expect(crypto.searchLocalPlaintexts('hola')).toEqual([migratedLegacyFormat, complete]);
    expect(outbox.entries()).toHaveLength(1);
    expect(warnings).toEqual([]);

    // The pending deletions fail late: each is logged, without content.
    idb.failBlockedDeletes();
    await vi.waitFor(() => {
      expect(warnings).toEqual([
        'Could not delete legacy IndexedDB database chat-rsa.messages.2',
        'Could not delete legacy IndexedDB database chat-rsa.outbox.2',
      ]);
    });
  });

  it('retries the deletion on the next start after a late deletion error (S9 R24)', async () => {
    const idb = createFakeIndexedDb(legacySeed());
    idb.blockedDeletes.add('chat-rsa.messages.2');
    const warnings: string[] = [];
    const { crypto } = services(idb.factory, warnings);
    await crypto.ensureSession(2);
    idb.failBlockedDeletes();
    await vi.waitFor(() => {
      expect(warnings).toEqual(['Could not delete legacy IndexedDB database chat-rsa.messages.2']);
    });

    crypto.reset();
    await crypto.ensureSession(2);
    expect(idb.deleted).toEqual(['chat-rsa.messages.2', 'chat-rsa.messages.2']);
    expect(idb.names()).not.toContain('chat-rsa.messages.2');
  });
});
