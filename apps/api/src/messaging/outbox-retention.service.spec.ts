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

  it('purges once per interval after bootstrap, and stops on shutdown', async () => {
    const retention = new OutboxRetention(deadLetters, inbox);
    retention.onApplicationBootstrap();
    expect(purge).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS);
    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge).toHaveBeenCalledWith({
      failedBefore: new Date(Date.parse('2026-12-21T13:00:00Z') - DEAD_LETTER_RETENTION_MS),
    });
    expect(prune).toHaveBeenCalledWith('30d');

    retention.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS * 3);
    expect(purge).toHaveBeenCalledTimes(1);
  });

  it('logs a failed purge as a warning and keeps the schedule', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(vi.fn());
    purge.mockRejectedValueOnce(new Error('database unavailable'));
    const retention = new OutboxRetention(deadLetters, inbox);
    retention.onApplicationBootstrap();

    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS);
    expect(warn).toHaveBeenCalledWith('Outbox retention failed: database unavailable');

    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS);
    expect(purge).toHaveBeenCalledTimes(2);
    retention.onModuleDestroy();
  });
});
