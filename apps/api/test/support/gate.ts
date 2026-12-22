export type Gate = {
  readonly promise: Promise<void>;
  readonly release: () => void;
};

/** A promise that stays pending until `release` is called. */
export function createGate(): Gate {
  const resolvers: Array<() => void> = [];
  const promise = new Promise<void>((resolve) => {
    resolvers.push(resolve);
  });
  return {
    promise,
    release: () => {
      for (const resolve of resolvers) {
        resolve();
      }
    },
  };
}
