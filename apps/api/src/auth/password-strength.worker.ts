/**
 * Zxcvbn on a worker thread (A3), started by `PasswordStrengthService`. It receives only the scored
 * prefixes and answers `{ id, score }`. It imports packages only (no relative modules), so Node can
 * load it from source (`.ts`, type stripping) in tests and from `dist` (`.js`) in production.
 */
import { ZxcvbnFactory } from '@zxcvbn-ts/core';
import { adjacencyGraphs, dictionary } from '@zxcvbn-ts/language-common';
import { parentPort } from 'node:worker_threads';

type StrengthRequest = {
  readonly id: number;
  readonly password: string;
  readonly userInputs: readonly string[];
};

const scorer = new ZxcvbnFactory({
  dictionary: { ...dictionary },
  graphs: adjacencyGraphs,
});

function isStrengthRequest(value: unknown): value is StrengthRequest {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'number' &&
    'password' in value &&
    typeof value.password === 'string' &&
    'userInputs' in value &&
    Array.isArray(value.userInputs) &&
    value.userInputs.every((input) => typeof input === 'string')
  );
}

parentPort?.on('message', (request: unknown) => {
  if (!isStrengthRequest(request)) {
    return;
  }
  const { score } = scorer.check(request.password, [...request.userInputs]);
  // A worker message has no target origin (the rule is for windows).
  // eslint-disable-next-line unicorn/require-post-message-target-origin
  parentPort?.postMessage({ id: request.id, score });
});
