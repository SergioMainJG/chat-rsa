import { Logger, type OnApplicationShutdown } from '@nestjs/common';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import { TooManyRequestsException } from '../common/http/too-many-requests.exception.js';

export const MAX_SCORED_PASSWORD_LENGTH = 32;
export const MIN_PASSWORD_SCORE = 3;

/** How long one check may wait for the worker, queue included, before it fails. */
export const STRENGTH_CHECK_TIMEOUT_MS = 5000;

/**
 * Checks waiting for the worker at once. At about 40 ms for the slowest scored prefix, a full queue
 * drains well within the timeout, so a burst is refused with 429 instead of timing out together.
 */
export const MAX_PENDING_STRENGTH_CHECKS = 64;

/** `.ts` next to the source under the tests, `.js` next to the build in `dist`. */
const DEFAULT_WORKER_URL = new URL(
  `password-strength.worker${extname(fileURLToPath(import.meta.url))}`,
  import.meta.url,
);

export type PasswordStrengthOptions = {
  readonly maxPending?: number;
  readonly timeoutMs?: number;
  /** For tests: the worker script to start instead of `password-strength.worker`. */
  readonly workerUrl?: URL;
};

type Pending = {
  readonly reject: (error: Error) => void;
  readonly resolve: (score: number) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

/**
 * Zxcvbn on a `worker_threads` worker (A3, legacy F-09), so a slow check never holds back other
 * requests. The worker starts on the first check and does not keep the process alive; only the
 * scored prefixes (32 code points) cross to it. While `maxPending` checks wait, a new one is
 * refused with 429 at once. A check that takes longer than the timeout, or a worker that fails or
 * exits, fails every pending check and the worker is replaced on the next one; the sign-up then
 * fails closed (500) and creates nothing. The worker stops on application shutdown.
 */
export class PasswordStrengthService implements OnApplicationShutdown {
  readonly #logger = new Logger(PasswordStrengthService.name);
  readonly #maxPending: number;
  #nextId = 0;
  readonly #pending = new Map<number, Pending>();
  readonly #timeoutMs: number;
  #worker: null | Worker = null;
  readonly #workerUrl: URL;

  constructor({
    maxPending = MAX_PENDING_STRENGTH_CHECKS,
    timeoutMs = STRENGTH_CHECK_TIMEOUT_MS,
    workerUrl = DEFAULT_WORKER_URL,
  }: PasswordStrengthOptions = {}) {
    this.#maxPending = maxPending;
    this.#timeoutMs = timeoutMs;
    this.#workerUrl = workerUrl;
  }

  /** Stops the worker and fails the pending checks. */
  close(): void {
    this.#fail(new Error('Password strength meter closed'));
  }

  /** Resolves true when the password scores >= 3 against zxcvbn with the username as user input. */
  async isStrongEnough(password: string, username: string): Promise<boolean> {
    const boundedName = scoredPrefix(username);
    const score = await this.#score(scoredPrefix(password), boundedName ? [boundedName] : []);
    return score >= MIN_PASSWORD_SCORE;
  }

  onApplicationShutdown(): void {
    this.close();
  }

  #ensureWorker(): Worker {
    if (this.#worker) {
      return this.#worker;
    }
    const worker = new Worker(this.#workerUrl);
    worker.unref();
    worker.on('message', (reply: unknown) => {
      if (!isStrengthReply(reply)) {
        return;
      }
      const pending = this.#pending.get(reply.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.#pending.delete(reply.id);
        pending.resolve(reply.score);
      }
    });
    // Events of a worker already replaced must not fail the checks of its successor.
    worker.on('error', (error: Error) => {
      // R15: the original error is logged and kept as the cause of every failed check.
      this.#logger.error('Password strength worker failed', error.stack ?? error.message);
      if (this.#worker === worker) {
        this.#fail(new Error('Password strength worker failed', { cause: error }));
      }
    });
    worker.on('exit', () => {
      if (this.#worker === worker) {
        this.#fail(new Error('Password strength worker exited'));
      }
    });
    this.#worker = worker;
    return worker;
  }

  #fail(error: Error): void {
    const worker = this.#worker;
    this.#worker = null;
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    if (worker) {
      void worker.terminate();
    }
  }

  async #score(password: string, userInputs: readonly string[]): Promise<number> {
    if (this.#pending.size >= this.#maxPending) {
      throw new TooManyRequestsException('Too many requests', 1);
    }
    const worker = this.#ensureWorker();
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#fail(new Error('Password strength check timed out'));
      }, this.#timeoutMs);
      this.#pending.set(id, { reject, resolve, timer });
      // A worker message has no target origin (the rule is for windows).
      // eslint-disable-next-line unicorn/require-post-message-target-origin
      worker.postMessage({ id, password, userInputs });
    });
  }
}

/** The first `MAX_SCORED_PASSWORD_LENGTH` code points: all zxcvbn ever sees. */
export function scoredPrefix(value: string): string {
  let out = '';
  let count = 0;
  for (const ch of value) {
    if (count >= MAX_SCORED_PASSWORD_LENGTH) {
      break;
    }
    out += ch;
    count += 1;
  }
  return out;
}

function isStrengthReply(value: unknown): value is { id: number; score: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'number' &&
    'score' in value &&
    typeof value.score === 'number'
  );
}
