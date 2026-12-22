import { inject, InjectionToken } from '@angular/core';

/**
 * The browser's IndexedDB factory, or null where there is none (SSR, jsdom). Tests provide a fake
 * so the plaintext store, the outbox and the legacy migration (S9 F5) run against real object
 * stores.
 */
export const INDEXED_DB = new InjectionToken<IDBFactory | null>('INDEXED_DB');

/** The provided factory, else the global `indexedDB`, else null. Call in an injection context. */
export function injectIndexedDb(): IDBFactory | null {
  const provided = inject(INDEXED_DB, { optional: true });
  if (provided !== null) {
    return provided;
  }
  return typeof indexedDB === 'undefined' ? null : indexedDB;
}

export async function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => {
      resolve(request.result);
    });
    request.addEventListener('error', () => {
      reject(request.error ?? new Error('IndexedDB request failed'));
    });
  });
}

export async function transactionDone(transaction: IDBTransaction): Promise<void> {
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
