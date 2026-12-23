/**
 * In-memory IndexedDB for unit tests (jsdom has none). It covers what the chat stores use: `open`
 * with `upgradeneeded`, `databases`, `deleteDatabase`, object stores with a `keyPath` (optionally
 * auto-incremented), and `get`, `getAll`, `getAllKeys`, `put`, `add` and `delete` in transactions
 * that complete once their requests succeeded. Requests answer asynchronously, like a browser. A
 * blocked `deleteDatabase` stays pending, and an `open` of that name waits behind it (as in a
 * browser) until `unblockDeletes` or `failBlockedDeletes` settles it. Writes to a database named in
 * `failedWrites` fail, and so does their transaction.
 */

export type FakeDatabaseSeed = {
  readonly stores: Readonly<Record<string, FakeStoreSeed>>;
  readonly version: number;
};

export type FakeIndexedDb = {
  /**
   * Names whose `deleteDatabase` is blocked (another tab keeps the database open): the request
   * fires `blocked` and stays pending until `unblockDeletes` or `failBlockedDeletes`.
   */
  readonly blockedDeletes: Set<string>;
  /** Every `deleteDatabase` call, in order. */
  readonly deleted: readonly string[];
  readonly factory: IDBFactory;
  /**
   * Fails every pending blocked deletion with an `error` (the database stays) and clears
   * `blockedDeletes`; opens waiting behind them then run.
   */
  readonly failBlockedDeletes: () => void;
  /**
   * Names of databases whose writes fail: every `put`, `add` and `delete` request fires `error`
   * without changing a row, and its transaction fires `error` instead of `complete`.
   */
  readonly failedWrites: Set<string>;
  /** Names of the databases that exist now. */
  readonly names: () => readonly string[];
  /** Records of one object store, or undefined when the database or store does not exist. */
  readonly records: (database: string, store: string) => readonly unknown[] | undefined;
  /**
   * The other tab closed: every pending blocked deletion succeeds (the database is gone) and
   * `blockedDeletes` is cleared; opens waiting behind them then run.
   */
  readonly unblockDeletes: () => void;
};

export type FakeStoreSeed = {
  readonly autoIncrement?: boolean;
  readonly keyPath: string;
  readonly records?: readonly unknown[];
};

type DatabaseState = {
  readonly stores: Map<string, StoreState>;
  version: number;
};

type FakeRequest = EventTarget & {
  error: DOMException | null;
  fail: (error: DOMException) => void;
  result: unknown;
  succeed: (result: unknown) => void;
};

type StoreState = {
  readonly autoIncrement: boolean;
  readonly keyPath: string;
  readonly rows: Map<string, unknown>;
};

export function createFakeIndexedDb(
  seed: Readonly<Record<string, FakeDatabaseSeed>> = {},
): FakeIndexedDb {
  const databases = new Map<string, DatabaseState>();
  for (const [name, database] of Object.entries(seed)) {
    const stores = new Map<string, StoreState>();
    for (const [storeName, store] of Object.entries(database.stores)) {
      const state = newStore(store.keyPath, store.autoIncrement ?? false);
      for (const record of store.records ?? []) {
        putRow(state, record);
      }
      stores.set(storeName, state);
    }
    databases.set(name, { stores, version: database.version });
  }
  const deleted: string[] = [];
  const blockedDeletes = new Set<string>();
  const failedWrites = new Set<string>();
  /** Blocked deletions still pending, by database name. */
  const pendingDeletes = new Map<string, FakeRequest[]>();
  /** Opens waiting behind a pending deletion of their database, by name. */
  const waitingOpens = new Map<string, Array<() => void>>();

  const settlePendingDeletes = (outcome: 'error' | 'success'): void => {
    blockedDeletes.clear();
    const settled = [...pendingDeletes.entries()];
    pendingDeletes.clear();
    for (const [name, requests] of settled) {
      if (outcome === 'success') {
        databases.delete(name);
      }
      for (const request of requests) {
        if (outcome === 'success') {
          request.succeed(null);
        } else {
          request.fail(new DOMException(`Could not delete ${name}`, 'UnknownError'));
        }
      }
      const opens = waitingOpens.get(name) ?? [];
      waitingOpens.delete(name);
      for (const open of opens) {
        later(open);
      }
    }
  };

  const factory = {
    cmp(): number {
      throw new Error('not used');
    },
    async databases(): Promise<IDBDatabaseInfo[]> {
      await Promise.resolve();
      return [...databases.entries()].map(([name, state]) => ({ name, version: state.version }));
    },
    deleteDatabase(name: string): IDBOpenDBRequest {
      deleted.push(name);
      const request = fakeRequest();
      later(() => {
        if (blockedDeletes.has(name)) {
          pendingDeletes.set(name, [...(pendingDeletes.get(name) ?? []), request]);
          request.dispatchEvent(new Event('blocked'));
          return;
        }
        databases.delete(name);
        request.succeed(null);
      });
      return asOpenRequest(request);
    },
    open(name: string, version?: number): IDBOpenDBRequest {
      const request = fakeRequest();
      const run = (): void => {
        let state = databases.get(name);
        const oldVersion = state?.version ?? 0;
        const wanted = version ?? (oldVersion === 0 ? 1 : oldVersion);
        if (wanted < oldVersion) {
          request.fail(new DOMException('Requested version is lower', 'VersionError'));
          return;
        }
        if (!state) {
          state = { stores: new Map(), version: 0 };
          databases.set(name, state);
        }
        const connection = fakeConnection(name, state, failedWrites);
        request.result = connection;
        if (wanted > oldVersion) {
          state.version = wanted;
          request.dispatchEvent(
            Object.assign(new Event('upgradeneeded'), { newVersion: wanted, oldVersion }),
          );
        }
        request.succeed(connection);
      };
      later(() => {
        if (pendingDeletes.has(name)) {
          // A browser runs an open only after the deletion queued before it settles.
          waitingOpens.set(name, [...(waitingOpens.get(name) ?? []), run]);
          return;
        }
        run();
      });
      return asOpenRequest(request);
    },
  };

  return {
    blockedDeletes,
    deleted,
    factory,
    failBlockedDeletes: () => {
      settlePendingDeletes('error');
    },
    failedWrites,
    names: () => [...databases.keys()],
    records: (database, store) => {
      const rows = databases.get(database)?.stores.get(store)?.rows;
      return rows ? [...rows.values()].map((row) => structuredClone(row)) : undefined;
    },
    unblockDeletes: () => {
      settlePendingDeletes('success');
    },
  };
}

function asOpenRequest(request: FakeRequest): IDBOpenDBRequest {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- minimal IDBOpenDBRequest double
  return request as unknown as IDBOpenDBRequest;
}

function fakeConnection(
  name: string,
  state: DatabaseState,
  failedWrites: ReadonlySet<string>,
): IDBDatabase {
  const connection = {
    close(): void {
      // Nothing to release.
    },
    createObjectStore(storeName: string, options?: IDBObjectStoreParameters) {
      const keyPath = typeof options?.keyPath === 'string' ? options.keyPath : 'id';
      state.stores.set(storeName, newStore(keyPath, options?.autoIncrement ?? false));
      return { createIndex: () => null };
    },
    name,
    objectStoreNames: {
      contains: (storeName: string) => state.stores.has(storeName),
    },
    transaction(storeNames: readonly string[] | string) {
      const names = typeof storeNames === 'string' ? [storeNames] : [...storeNames];
      return fakeTransaction(state, names, () => failedWrites.has(name));
    },
    get version() {
      return state.version;
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- minimal IDBDatabase double
  return connection as unknown as IDBDatabase;
}

function fakeRequest(): FakeRequest {
  const target = new EventTarget();
  const request: FakeRequest = Object.assign(target, {
    error: null,
    fail(error: DOMException) {
      request.error = error;
      target.dispatchEvent(new Event('error'));
    },
    result: null,
    succeed(result: unknown) {
      request.result = result;
      target.dispatchEvent(new Event('success'));
    },
  });
  return request;
}

function fakeTransaction(
  state: DatabaseState,
  names: readonly string[],
  writesFail: () => boolean,
): IDBTransaction {
  const target = new EventTarget();
  let pending = 0;
  let finished = false;
  const finishSoon = (): void => {
    later(() => {
      if (pending === 0 && !finished) {
        finished = true;
        target.dispatchEvent(new Event('complete'));
      }
    });
  };
  const run = (work: () => unknown): FakeRequest => {
    pending += 1;
    const request = fakeRequest();
    later(() => {
      pending -= 1;
      try {
        request.succeed(work());
      } catch (error) {
        request.fail(
          error instanceof DOMException ? error : new DOMException(String(error), 'DataError'),
        );
        target.dispatchEvent(new Event('error'));
        return;
      }
      finishSoon();
    });
    return request;
  };
  const write = (work: () => unknown): FakeRequest =>
    run(() => {
      if (writesFail()) {
        throw new DOMException('Write failed', 'UnknownError');
      }
      return work();
    });
  finishSoon();

  const transaction = Object.assign(target, {
    error: null,
    objectStore(storeName: string) {
      const store = state.stores.get(storeName);
      if (!store || !names.includes(storeName)) {
        throw new DOMException(`No object store ${storeName}`, 'NotFoundError');
      }
      return {
        add: (value: unknown) =>
          write(() => {
            if (store.rows.has(keyOf(store, value))) {
              throw new DOMException('Key already exists', 'ConstraintError');
            }
            return putRow(store, value);
          }),
        delete: (key: IDBValidKey) =>
          write(() => {
            store.rows.delete(keyText(key));
            return null;
          }),
        get: (key: IDBValidKey) => run(() => structuredClone(store.rows.get(keyText(key)))),
        getAll: () => run(() => [...store.rows.values()].map((row) => structuredClone(row))),
        getAllKeys: () =>
          run(() => [...store.rows.values()].map((row) => fieldOf(row, store.keyPath))),
        put: (value: unknown) => write(() => putRow(store, value)),
      };
    },
  });
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- minimal IDBTransaction double
  return transaction as unknown as IDBTransaction;
}

function fieldOf(value: unknown, field: string): unknown {
  const record: Readonly<Record<string, unknown>> =
    typeof value === 'object' && value !== null ? { ...value } : {};
  return record[field];
}

/** The key a record gets: its `keyPath` field, or the next number in an auto-incremented store. */
function keyOf(store: StoreState, value: unknown): string {
  const key = fieldOf(value, store.keyPath);
  if (key === undefined && store.autoIncrement) {
    const used = [...store.rows.keys()].map(Number).filter((n) => Number.isInteger(n));
    return String(Math.max(0, ...used) + 1);
  }
  if (typeof key !== 'string' && typeof key !== 'number') {
    throw new DOMException('Missing key', 'DataError');
  }
  return String(key);
}

function keyText(key: IDBValidKey): string {
  return typeof key === 'string' || typeof key === 'number' ? String(key) : JSON.stringify(key);
}

function later(work: () => void): void {
  setTimeout(work, 0);
}

function newStore(keyPath: string, autoIncrement: boolean): StoreState {
  return { autoIncrement, keyPath, rows: new Map() };
}

function putRow(store: StoreState, value: unknown): unknown {
  const record: Record<string, unknown> =
    typeof value === 'object' && value !== null ? structuredClone({ ...value }) : {};
  const key = keyOf(store, record);
  if (record[store.keyPath] === undefined) {
    record[store.keyPath] = Number(key);
  }
  store.rows.set(key, record);
  return record[store.keyPath];
}
