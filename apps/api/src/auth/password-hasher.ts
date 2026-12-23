import { PasswordHasher } from '@nestjs/authentication';
import { Logger } from '@nestjs/common';
import { verify as verifyArgon2 } from '@node-rs/argon2';

import { TooManyRequestsException } from '../common/http/too-many-requests.exception.js';

/**
 * Memory one password derivation may use: the legacy argon2id budget (`m=65536` KiB). Holds for new
 * hashes, for stored hashes and for the dummy hash an unknown name is checked against.
 */
export const MAX_DERIVATION_MEMORY_BYTES = 64 * 1024 * 1024;

/** Scrypt N = 2^16 with r = 8: 128·N·r = 64 MiB per derivation, `MAX_DERIVATION_MEMORY_BYTES`. */
export const DEFAULT_SCRYPT_LOG_N = 16;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

/**
 * Password checks and hashes running at once. The libuv threadpool, where both scrypt and argon2
 * run, has 4 threads by default, so more would only wait there; with 64 MiB each this keeps hashing
 * at 256 MiB at most.
 */
export const MAX_CONCURRENT_DERIVATIONS = 4;

/**
 * Checks that may wait for a free slot. At about 0.1-0.2 s per derivation a full queue drains in
 * about a second; past it a request answers 429 at once instead of queueing without bound.
 */
export const MAX_WAITING_DERIVATIONS = 16;

/** Seconds a refused request is told to wait (`Retry-After`). */
const RETRY_AFTER_SECONDS = 1;

/**
 * The limits legacy argon2id hashes are checked with:
 * `$argon2id$v=19$m=<KiB>,t=<passes>,p=<lanes>$`.
 */
const ARGON2ID_HEADER =
  /^\$argon2id\$v=19\$m=(?<memory>\d{1,10}),t=(?<passes>\d{1,3}),p=(?<lanes>\d{1,3})\$/u;
const MAX_ARGON2_PASSES = 4;
const MAX_ARGON2_LANES = 8;
const SCRYPT_HEADER = /^\$scrypt\$ln=(?<logN>\d{1,2}),r=(?<r>\d{1,3}),p=\d{1,3}\$/u;
/** `PasswordHasher` refuses longer input; legacy accounts never had more than 256 characters. */
const MAX_PASSWORD_LENGTH = 4096;

export type BoundedPasswordHasherOptions = {
  /** Scrypt cost; at most `DEFAULT_SCRYPT_LOG_N`, so a derivation never needs more than 64 MiB. */
  readonly logN?: number;
};

/**
 * Caps the password derivations running at once (B1). `run` starts the task when a slot is free,
 * queues it while fewer than `maxWaiting` wait, and otherwise refuses it with a 429.
 */
export class PasswordDerivationLimiter {
  #active = 0;
  readonly #waiting: Array<() => void> = [];

  constructor(
    readonly maxConcurrent = MAX_CONCURRENT_DERIVATIONS,
    readonly maxWaiting = MAX_WAITING_DERIVATIONS,
  ) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#active < this.maxConcurrent) {
      this.#active += 1;
    } else if (this.#waiting.length < this.maxWaiting) {
      // The slot is handed over by the task that frees it, so `#active` already counts this one.
      await new Promise<void>((resolve) => {
        this.#waiting.push(resolve);
      });
    } else {
      throw new TooManyRequestsException('Too many requests', RETRY_AFTER_SECONDS);
    }
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      if (next) {
        next();
      } else {
        this.#active -= 1;
      }
    }
  }
}

/**
 * `PasswordHasher` (scrypt) with every derivation bounded to 64 MiB and run through the
 * `PasswordDerivationLimiter`, plus the check of legacy argon2id hashes (B2).
 */
export class BoundedPasswordHasher {
  readonly #inner: PasswordHasher;
  readonly #logger = new Logger(BoundedPasswordHasher.name);

  constructor(
    private readonly limiter: PasswordDerivationLimiter,
    { logN = DEFAULT_SCRYPT_LOG_N }: BoundedPasswordHasherOptions = {},
  ) {
    if (!fitsMemoryBudget(logN, SCRYPT_R)) {
      throw new RangeError(
        `BoundedPasswordHasher: logN ${String(logN)} needs more than 64 MiB per derivation`,
      );
    }
    this.#inner = new PasswordHasher({ logN, p: SCRYPT_P, r: SCRYPT_R });
  }

  async hash(password: string): Promise<string> {
    return this.limiter.run(async () => this.#inner.hash(password));
  }

  /** `true` for a stored hash that `verify` checks with argon2id, and that sign-in replaces. */
  isLegacyArgon2(encoded: string): boolean {
    return encoded.startsWith('$argon2');
  }

  needsRehash(encoded: string): boolean {
    return this.#inner.needsRehash(encoded);
  }

  /**
   * Constant-time check of `password` against a stored scrypt or legacy argon2id hash. An unknown
   * user (`undefined`), or a hash whose parameters would need more than 64 MiB, is checked against
   * the dummy hash instead and answers `false`, so the timing does not single it out.
   */
  async verify(password: string, encoded: null | string | undefined): Promise<boolean> {
    return this.limiter.run(async () => {
      if (encoded && this.isLegacyArgon2(encoded)) {
        return this.#verifyArgon2(password, encoded);
      }
      if (encoded && !scryptFitsBudget(encoded)) {
        // R15: only the reason, never the hash or the password.
        this.#logger.warn(
          'Stored scrypt hash refused: its parameters need more than 64 MiB per derivation',
        );
        await this.#inner.verify(password, null);
        return false;
      }
      return this.#inner.verify(password, encoded);
    });
  }

  async #verifyArgon2(password: string, encoded: string): Promise<boolean> {
    const limits = ARGON2ID_HEADER.exec(encoded)?.groups;
    const memoryKiB = Number(limits?.['memory']);
    const passes = Number(limits?.['passes']);
    const lanes = Number(limits?.['lanes']);
    const refusal = argon2Refusal(limits, memoryKiB, passes, lanes);
    if (refusal) {
      // R15: only the reason, never the hash or the password.
      this.#logger.warn(`Stored argon2 hash refused: ${refusal}`);
    }
    if (refusal || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
      // Not a hash the legacy app made: same work as an unknown user, then refuse.
      await this.#inner.verify(password, null);
      return false;
    }
    try {
      // The legacy app hashed the password as typed (no NFKC), so it is checked as typed.
      return await verifyArgon2(encoded, password);
    } catch {
      return false;
    }
  }
}

/** Why a stored argon2 hash's header is not one the legacy app made, or `null` when it is. */
function argon2Refusal(
  limits: Record<string, string | undefined> | undefined,
  memoryKiB: number,
  passes: number,
  lanes: number,
): null | string {
  if (!limits) {
    return 'not an argon2id v19 hash with readable parameters';
  }
  if (memoryKiB * 1024 > MAX_DERIVATION_MEMORY_BYTES) {
    return 'its memory cost needs more than 64 MiB per derivation';
  }
  if (passes > MAX_ARGON2_PASSES) {
    return `more than ${String(MAX_ARGON2_PASSES)} passes`;
  }
  if (lanes > MAX_ARGON2_LANES) {
    return `more than ${String(MAX_ARGON2_LANES)} lanes`;
  }
  return null;
}

function fitsMemoryBudget(logN: number, r: number): boolean {
  return 128 * 2 ** logN * r <= MAX_DERIVATION_MEMORY_BYTES;
}

/** A stored scrypt hash with parameters `PasswordHasher` cannot read is its concern, not this one. */
function scryptFitsBudget(encoded: string): boolean {
  const cost = SCRYPT_HEADER.exec(encoded)?.groups;
  if (!cost) {
    return true;
  }
  return fitsMemoryBudget(Number(cost['logN']), Number(cost['r']));
}
