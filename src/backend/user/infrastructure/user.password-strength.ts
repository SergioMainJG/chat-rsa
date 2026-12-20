import { TooManyRequestsError } from '../../shared/domain/app.error.ts';
import { PasswordStrengthMeter } from '../domain/user.security.ts';
import {
  type Password,
  passwordStrengthScore,
  scoredPrefix,
} from '../domain/user.value-objects.ts';
import { isStrengthReply, type StrengthRequest } from './user.password-strength.protocol.ts';

/** How long one check may wait for the worker, queue included, before it fails. */
export const STRENGTH_CHECK_TIMEOUT_MS = 5000;

/**
 * Checks waiting for the worker at once. At about 40 ms for the slowest scored prefix, a full queue
 * drains well within the timeout, so a burst is refused with 429 instead of timing out together.
 */
export const MAX_PENDING_STRENGTH_CHECKS = 64;

/** The server runs from source (`bun src/backend/main.ts`, also in the image), so the worker is too. */
const DEFAULT_WORKER_URL = new URL('user.password-strength.worker.ts', import.meta.url).href;

export type WorkerMeterOptions = {
  readonly maxPending?: number;
  readonly timeoutMs?: number;
  /** For tests: the worker script to start instead of `user.password-strength.worker.ts`. */
  readonly workerUrl?: string;
};

type Pending = {
  readonly reject: (error: Error) => void;
  readonly resolve: (score: number) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

/** Bun's `Worker.unref`, which the DOM `Worker` typings lack. */
type Unrefable = { readonly unref: () => void };

/** Scores on the calling thread. For tests and tools; it blocks the event loop while it runs. */
export class InProcessPasswordStrengthMeter extends PasswordStrengthMeter {
  // eslint-disable-next-line @typescript-eslint/require-await -- in-process adapter of an async port
  override async score(password: Password, userInputs: readonly string[]): Promise<number> {
    return passwordStrengthScore(password.value, userInputs);
  }
}

/**
 * Scores in a Bun worker, so a slow zxcvbn check never holds back other requests (F-09). The worker
 * starts on the first check and does not keep the process alive. Only the scored prefixes cross to
 * the worker. While `maxPending` checks wait, a new one is refused with 429 at once. A check that
 * takes longer than the timeout, or a worker that fails or exits, fails every pending check and
 * replaces the worker on the next one; the sign-up then fails closed (500) and creates nothing.
 */
export class WorkerPasswordStrengthMeter extends PasswordStrengthMeter {
  readonly #maxPending: number;
  #nextId = 0;
  readonly #pending = new Map<number, Pending>();
  readonly #timeoutMs: number;
  #worker: null | Worker = null;
  readonly #workerUrl: string;

  constructor({
    maxPending = MAX_PENDING_STRENGTH_CHECKS,
    timeoutMs = STRENGTH_CHECK_TIMEOUT_MS,
    workerUrl = DEFAULT_WORKER_URL,
  }: WorkerMeterOptions = {}) {
    super();
    this.#maxPending = maxPending;
    this.#timeoutMs = timeoutMs;
    this.#workerUrl = workerUrl;
  }

  /** Stops the worker and fails the pending checks. */
  close(): void {
    this.#fail(new Error('Password strength meter closed'));
  }

  override async score(password: Password, userInputs: readonly string[]): Promise<number> {
    if (this.#pending.size >= this.#maxPending) {
      throw new TooManyRequestsError('Too many requests', 1);
    }
    const worker = this.#ensureWorker();
    const id = this.#nextId;
    this.#nextId += 1;
    const request: StrengthRequest = {
      id,
      password: scoredPrefix(password.value),
      userInputs: userInputs.map((input) => scoredPrefix(input)),
    };
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#fail(new Error('Password strength check timed out'));
      }, this.#timeoutMs);
      this.#pending.set(id, { reject, resolve, timer });
      try {
        // A worker message has no target origin (the rule is for windows).
        // eslint-disable-next-line unicorn/require-post-message-target-origin
        worker.postMessage(request);
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(
          error instanceof Error ? error : new Error('Password strength check could not be sent'),
        );
      }
    });
  }

  #ensureWorker(): Worker {
    if (this.#worker !== null) {
      return this.#worker;
    }
    const worker = new Worker(this.#workerUrl);
    // Bun's Worker can be unref'd (the DOM typings do not know it), so it never holds the process.
    (worker as Partial<Unrefable> & Worker).unref?.();
    worker.addEventListener('message', (event: MessageEvent<unknown>) => {
      const reply = event.data;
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
    // A replaced worker's late events must not fail the checks of the one that replaced it.
    worker.addEventListener('error', (event: ErrorEvent) => {
      if (this.#worker === worker) {
        this.#fail(new Error(`Password strength worker failed: ${event.message}`));
      }
    });
    worker.addEventListener('close', () => {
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
    worker?.terminate();
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const { reject, timer } of pending) {
      clearTimeout(timer);
      reject(error);
    }
  }
}
