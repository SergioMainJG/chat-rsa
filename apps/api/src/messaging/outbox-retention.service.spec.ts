import type { OutboxDeadLetters, OutboxInbox } from '@nestjs/outbox';

import { Logger } from '@nestjs/common';

import {
  DEAD_LETTER_RETENTION_MS,
  INBOX_RETENTION,
  OutboxRetention,
  RETENTION_INTERVAL_MS,
} from './outbox-retention.service.js';

describe('OutboxRetention (S9 advisory: dead letters purged)', () => {
  const purge = vi.fn<OutboxDeadLetters['purge']>();
  const prune = vi.fn<OutboxInbox['prune']>();
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- partial double
  const deadLetters = { purge } as unknown as OutboxDeadLetters;
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- partial double
  const inbox = { prune } as unknown as OutboxInbox;

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-21T12:00:00Z') });
    purge.mockReset().mockResolvedValue(0);
    prune.mockReset().mockResolvedValue(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps dead letters 14 days and the inbox 30 days', () => {
    expect(DEAD_LETTER_RETENTION_MS).toBe(14 * 86_400_000);
    expect(INBOX_RETENTION).toBe('30d');
    expect(RETENTION_INTERVAL_MS).toBe(3_600_000);
  });

  it('purges once at bootstrap, then once per interval, and stops on shutdown', async () => {
    const retention = new OutboxRetention(deadLetters, inbox);
    // Startup does not wait for the first run: nothing has run until the microtasks drain.
    retention.onApplicationBootstrap();
    expect(prune).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge).toHaveBeenLastCalledWith({
      failedBefore: new Date(Date.parse('2026-12-21T12:00:00Z') - DEAD_LETTER_RETENTION_MS),
    });
    expect(prune).toHaveBeenCalledTimes(1);
    expect(prune).toHaveBeenLastCalledWith('30d');

    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS);
    expect(purge).toHaveBeenCalledTimes(2);
    expect(purge).toHaveBeenLastCalledWith({
      failedBefore: new Date(Date.parse('2026-12-21T13:00:00Z') - DEAD_LETTER_RETENTION_MS),
    });
    expect(prune).toHaveBeenCalledTimes(2);

    retention.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS * 3);
    expect(purge).toHaveBeenCalledTimes(2);
  });

  it('does not delay startup when the first run fails, and logs it', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(vi.fn());
    purge.mockRejectedValueOnce(new Error('database unavailable'));
    const retention = new OutboxRetention(deadLetters, inbox);
    expect(() => {
      retention.onApplicationBootstrap();
    }).not.toThrow();

    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith('Outbox retention failed: database unavailable');
    expect(prune).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS);
    expect(purge).toHaveBeenCalledTimes(2);
    expect(prune).toHaveBeenCalledTimes(1);
    retention.onModuleDestroy();
  });

  it('logs a failed purge as a warning and keeps the schedule', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(vi.fn());
    purge.mockRejectedValueOnce(new Error('database unavailable'));
    const retention = new OutboxRetention(deadLetters, inbox);
    retention.onApplicationBootstrap();

    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith('Outbox retention failed: database unavailable');

    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS);
    expect(purge).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    retention.onModuleDestroy();
  });
});
