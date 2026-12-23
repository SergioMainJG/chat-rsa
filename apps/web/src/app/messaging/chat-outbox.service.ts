import type { MessageSendPayload } from '@chat-rsa/contracts/messaging-socket';

import { Service, signal } from '@angular/core';

import { injectIndexedDb } from './indexed-db';
import { migrateLegacyOutbox } from './legacy-stores.migration';
import { injectMessagingLogger } from './messaging-logger';

export type OutboxEntry = {
  readonly createdAt: string;
  readonly error?: string;
  readonly idempotencyKey: string;
  readonly payload?: MessageSendPayload;
  readonly roomId: string;
  readonly status: 'failed' | 'pending';
  readonly text: string;
};

const OUTBOX_STORE_NAME = 'outbox';

/**
 * User-scoped IndexedDB outbox for outgoing chat messages (S9). Messages are persisted as `pending`
 * before sending, reconciled on `message.ack`, retried on reconnect, and marked `failed` on
 * permanent server refusals.
 */
@Service()
export class ChatOutboxService {
  readonly entries = signal<readonly OutboxEntry[]>([]);

  private activeUserId: null | number = null;
  private db: IDBDatabase | null = null;
  private readonly indexedDb = injectIndexedDb();
  private readonly logger = injectMessagingLogger();

  async attachPayload(idempotencyKey: string, payload: MessageSendPayload): Promise<void> {
    let updated: OutboxEntry | undefined;
    this.entries.update((list) =>
      list.map((entry) => {
        if (entry.idempotencyKey !== idempotencyKey) {
          return entry;
        }
        updated = { ...entry, error: undefined, payload, status: 'pending' };
        return updated;
      }),
    );
    if (updated) {
      await this.putEntry(updated);
    }
  }

  async clearPayload(idempotencyKey: string): Promise<void> {
    let updated: OutboxEntry | undefined;
    this.entries.update((list) =>
      list.map((entry) => {
        if (entry.idempotencyKey !== idempotencyKey) {
          return entry;
        }
        const { payload: _dropped, ...rest } = entry;
        updated = { ...rest, status: 'pending' };
        return updated;
      }),
    );
    if (updated) {
      await this.putEntry(updated);
    }
  }

  async enqueue(roomId: string, text: string): Promise<OutboxEntry> {
    const entry: OutboxEntry = {
      createdAt: new Date().toISOString(),
      idempotencyKey: crypto.randomUUID(),
      roomId,
      status: 'pending',
      text,
    };
    this.entries.update((list) => [...list, entry]);
    await this.putEntry(entry);
    return entry;
  }

  async init(userId: number): Promise<void> {
    if (this.activeUserId === userId) {
      return;
    }
    this.activeUserId = userId;
    const factory = this.indexedDb;
    if (factory === null) {
      return;
    }
    try {
      const db = await openOutboxDb(factory, userId);
      this.db = db;
      // S9 F5: queued messages of the Bun app (`chat-rsa.outbox.<userId>`) move in, then it is
      // deleted unless a row could not move (S9 R19).
      await migrateLegacyOutbox(factory, userId, db, OUTBOX_STORE_NAME, this.logger).catch(
        () => null,
      );
      const loaded = await readAllOutboxEntries(db);
      this.entries.set(loaded.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt)));
    } catch {
      // Fall back to in-memory outbox if IndexedDB is blocked.
    }
  }

  async markFailed(idempotencyKey: string, error: string): Promise<void> {
    let updated: OutboxEntry | undefined;
    this.entries.update((list) =>
      list.map((entry) => {
        if (entry.idempotencyKey !== idempotencyKey) {
          return entry;
        }
        updated = { ...entry, error, status: 'failed' };
        return updated;
      }),
    );
    if (updated) {
      await this.putEntry(updated);
    }
  }

  async markSent(idempotencyKey: string): Promise<void> {
    const exists = this.entries().some((e) => e.idempotencyKey === idempotencyKey);
    if (!exists) {
      return;
    }
    this.entries.update((list) => list.filter((e) => e.idempotencyKey !== idempotencyKey));
    await this.deleteEntry(idempotencyKey);
  }

  async removeForRoom(roomId: string): Promise<void> {
    const keys = this.entries()
      .filter((e) => e.roomId === roomId)
      .map((e) => e.idempotencyKey);
    this.entries.update((list) => list.filter((e) => e.roomId !== roomId));
    await Promise.all(keys.map(async (k) => this.deleteEntry(k)));
  }

  reset(): void {
    this.activeUserId = null;
    this.db?.close();
    this.db = null;
    this.entries.set([]);
  }

  private async deleteEntry(idempotencyKey: string): Promise<void> {
    const { db } = this;
    if (!db) {
      return;
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(OUTBOX_STORE_NAME, 'readwrite');
        tx.objectStore(OUTBOX_STORE_NAME).delete(idempotencyKey);
        tx.addEventListener('complete', () => {
          resolve();
        });
        tx.addEventListener('error', () => {
          reject(tx.error ?? new Error('Outbox delete failed'));
        });
      });
    } catch {
      // Non-fatal.
    }
  }

  private async putEntry(entry: OutboxEntry): Promise<void> {
    const { db } = this;
    if (!db) {
      return;
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(OUTBOX_STORE_NAME, 'readwrite');
        tx.objectStore(OUTBOX_STORE_NAME).put(entry);
        tx.addEventListener('complete', () => {
          resolve();
        });
        tx.addEventListener('error', () => {
          reject(tx.error ?? new Error('Outbox write failed'));
        });
      });
    } catch {
      // Non-fatal.
    }
  }
}

function isOutboxEntry(value: unknown): value is OutboxEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    'idempotencyKey' in value &&
    typeof value.idempotencyKey === 'string' &&
    'roomId' in value &&
    typeof value.roomId === 'string' &&
    'text' in value &&
    typeof value.text === 'string' &&
    'createdAt' in value &&
    typeof value.createdAt === 'string' &&
    'status' in value &&
    (value.status === 'pending' || value.status === 'failed')
  );
}

async function openOutboxDb(factory: IDBFactory, userId: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(`komwasai-outbox-${userId}`, 1);
    request.addEventListener('upgradeneeded', () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OUTBOX_STORE_NAME)) {
        db.createObjectStore(OUTBOX_STORE_NAME, { keyPath: 'idempotencyKey' });
      }
    });
    request.addEventListener('success', () => {
      resolve(request.result);
    });
    request.addEventListener('error', () => {
      reject(request.error ?? new Error('Failed to open outbox database'));
    });
  });
}

async function readAllOutboxEntries(db: IDBDatabase): Promise<OutboxEntry[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OUTBOX_STORE_NAME, 'readonly');
    const request = tx.objectStore(OUTBOX_STORE_NAME).getAll();
    request.addEventListener('success', () => {
      const raw: unknown = request.result;
      resolve(Array.isArray(raw) ? raw.filter((item) => isOutboxEntry(item)) : []);
    });
    request.addEventListener('error', () => {
      reject(request.error ?? new Error('Failed to read outbox entries'));
    });
  });
}
