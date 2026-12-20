import { describe, expect, test } from 'bun:test';

import { CLOCK_SKEW_TOLERANCE_MS, takeToken } from './token-bucket.ts';

const POLICY = { capacity: 3, refillPerSecond: 1 };

describe('takeToken', () => {
  test('a new bucket starts full and allows a burst up to its capacity', () => {
    let state = null;
    const allowed: boolean[] = [];
    for (let index = 0; index < 4; index += 1) {
      const { allowed: granted, state: next } = takeToken(state, POLICY, 0);
      allowed.push(granted);
      state = next;
    }
    expect(allowed).toEqual([true, true, true, false]);
  });

  test('an empty bucket reports when the next token arrives', () => {
    const empty = { tokens: 0, updatedAt: 0 };
    expect(takeToken(empty, POLICY, 250)).toEqual({
      allowed: false,
      retryAfterSeconds: 1,
      state: { tokens: 0.25, updatedAt: 250 },
    });
  });

  test('tokens refill over time but never above the capacity', () => {
    const outcome = takeToken({ tokens: 0, updatedAt: 0 }, POLICY, 60_000);
    expect(outcome.allowed).toBe(true);
    expect(outcome.state.tokens).toBe(2);
  });

  test('the refill is elapsed seconds times the refill rate', () => {
    const fast = { capacity: 10, refillPerSecond: 4 };
    const outcome = takeToken({ tokens: 0, updatedAt: 0 }, fast, 500);
    expect(outcome.allowed).toBe(true);
    expect(outcome.state.tokens).toBe(1);
  });

  test('a clock that goes backwards never mints tokens', () => {
    const outcome = takeToken({ tokens: 0, updatedAt: 5000 }, POLICY, 1000);
    expect(outcome.allowed).toBe(false);
    expect(outcome.state.tokens).toBe(0);
  });

  test('a clock that goes backwards keeps the newest timestamp, so returning to it refills nothing', () => {
    const policy = { capacity: 2, refillPerSecond: 1 };
    const back = takeToken({ tokens: 1, updatedAt: 1000 }, policy, 0);
    expect(back).toEqual({ allowed: true, retryAfterSeconds: 0, state: { tokens: 0, updatedAt: 1000 } });

    const again = takeToken(back.state, policy, 1000);
    expect(again.allowed).toBe(false);
    expect(again.state).toEqual({ tokens: 0, updatedAt: 1000 });
  });

  test('a timestamp far ahead of the clock is pulled back to the tolerance, so a forward jump locks out for at most 5 s', () => {
    const policy = { capacity: 2, refillPerSecond: 1 };
    const hourAhead = { tokens: 0, updatedAt: 3_600_000 };

    const denied = takeToken(hourAhead, policy, 0);
    expect(denied.allowed).toBe(false);
    expect(denied.state).toEqual({ tokens: 0, updatedAt: CLOCK_SKEW_TOLERANCE_MS });

    expect(takeToken(denied.state, policy, CLOCK_SKEW_TOLERANCE_MS + 1000).allowed).toBe(true);
  });

  test('Retry-After counts the time until the stored timestamp, so waiting it out lets the request through', () => {
    const policy = { capacity: 2, refillPerSecond: 1 };
    const denied = takeToken({ tokens: 1, updatedAt: 1000 }, policy, 0, 2);
    expect(denied).toEqual({
      allowed: false,
      retryAfterSeconds: 2,
      state: { tokens: 1, updatedAt: 1000 },
    });

    expect(takeToken(denied.state, policy, 2000, 2).allowed).toBe(true);
  });
});
