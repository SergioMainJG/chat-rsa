import { describe, expect, test } from 'bun:test';

import {
  MAX_NAME_LENGTH,
  MAX_PASSWORD_LENGTH,
  MAX_SCORED_PASSWORD_LENGTH,
  Password,
  UserName,
} from './user.value-objects.ts';

describe('UserName', () => {
  test.each(['alice', 'Alice42', '42', 'José'])('accepts %p', (raw) => {
    const result = UserName.create(raw);
    expect(result.ok && result.value.equals(UserName.restore(raw))).toBe(true);
  });

  test.each(['alice smith', ' alice', 'alice!', 'al-ice', 'a_b'])('rejects %p', (raw) => {
    expect(UserName.create(raw)).toEqual({
      error: { field: 'name', message: 'Name must contain only letters and numbers, without spaces' },
      ok: false,
    });
  });

  test.each(['', undefined, 42])('requires a string, got %p', (raw) => {
    expect(UserName.create(raw)).toEqual({ error: { field: 'name', message: 'Name is required' }, ok: false });
  });

  test('accepts exactly MAX_NAME_LENGTH characters and rejects one more', () => {
    expect(MAX_NAME_LENGTH).toBe(64);
    expect(UserName.create('a'.repeat(64)).ok).toBe(true);
    expect(UserName.create('a'.repeat(65))).toEqual({
      error: { field: 'name', message: 'Name must be at most 64 characters' },
      ok: false,
    });
  });
});

describe('Password', () => {
  test('accepts a password zxcvbn scores as strong', () => {
    expect(Password.create('correct-Horse-battery-st4ple').ok).toBe(true);
  });

  test.each(['password', '12345678', 'qwerty123'])('rejects the weak password %p', (raw) => {
    expect(Password.create(raw)).toEqual({ error: { field: 'password', message: 'Password is too weak' }, ok: false });
  });

  test('rejects a password built from the user name', () => {
    // Strong on its own (score 4), so only the user-input check can reject it.
    expect(Password.create('zephyrQuill42').ok).toBe(true);
    expect(Password.create('zephyrQuill42', ['zephyrQuill42'])).toEqual({
      error: { field: 'password', message: 'Password is too weak' },
      ok: false,
    });
  });

  // F-09: zxcvbn's cost grows with length (about 0.2-0.6 s at 256 characters), so only a bounded
  // prefix is scored and a long password cannot stall the event loop for every other request.
  test('scores only the first MAX_SCORED_PASSWORD_LENGTH characters', () => {
    expect(MAX_SCORED_PASSWORD_LENGTH).toBe(32);
    const strong = 'Xk9#mQ2$vL7@pR4!wZ8&nB5^';
    expect(Password.create(`${strong}${'a'.repeat(200)}`).ok).toBe(true);
    expect(Password.create(`${'a'.repeat(32)}${strong}`)).toEqual({
      error: { field: 'password', message: 'Password is too weak' },
      ok: false,
    });
  });

  test('still rejects a password equal to a name longer than the scored prefix', () => {
    const name = 'zephyrQuillLanternMarbleOrchid4207';
    expect(name.length).toBeGreaterThan(MAX_SCORED_PASSWORD_LENGTH);
    expect(Password.create(name).ok).toBe(true);
    expect(Password.create(name, [name])).toEqual({
      error: { field: 'password', message: 'Password is too weak' },
      ok: false,
    });
  });

  test('checks a 256-character password within a small time budget', () => {
    // A repeated sequence was the slowest 256-character input measured (about 0.3 s unbounded).
    const slowest = 'abcdefghij1234567890'.repeat(13).slice(0, MAX_PASSWORD_LENGTH);
    Password.create(slowest);

    const started = performance.now();
    Password.create(slowest, ['alice']);
    expect(performance.now() - started).toBeLessThan(100);
  });

  test.each(['', undefined, null])('requires a string, got %p', (raw) => {
    expect(Password.create(raw)).toEqual({ error: { field: 'password', message: 'Password is required' }, ok: false });
  });

  test('accepts exactly MAX_PASSWORD_LENGTH characters and rejects one more', () => {
    expect(MAX_PASSWORD_LENGTH).toBe(256);
    expect(Password.forVerification('a'.repeat(256)).ok).toBe(true);
    expect(Password.forVerification('a'.repeat(257))).toEqual({
      error: { field: 'password', message: 'Password must be at most 256 characters' },
      ok: false,
    });
  });
});
