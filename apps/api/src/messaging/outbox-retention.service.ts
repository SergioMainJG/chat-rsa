import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { OutboxDeadLetters, OutboxInbox } from '@nestjs/outbox';

/** Dead letters older than this are purged (the `@nestjs/outbox` README's retention). */
export const DEAD_LETTER_RETENTION_MS = 14 * 86_400_000;
/** Inbox records older than this are pruned; longer than any dead letter may wait for a requeue. */
export const INBOX_RETENTION = '30d';
/** How often the retention runs. Every instance runs it; the deletes are idempotent. */
export const RETENTION_INTERVAL_MS = 3_600_000;

/**
 * `@nestjs/outbox` keeps dead letters and inbox records until the application deletes them, so
 * their tables would grow without limit. This purges them on a timer (no `@nestjs/schedule`), as
 * the package's README suggests; a failure is logged and retried at the next run. The first run
 * starts at bootstrap without being awaited, so an instance restarted more often than the interval
 * still purges, and startup never waits for (or fails on) it.
 */
@Injectable()
export class OutboxRetention implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRetention.name);
  private timer: null | ReturnType<typeof setInterval> = null;

  constructor(
    private readonly deadLetters: OutboxDeadLetters,
    private readonly inbox: OutboxInbox,
  ) {}

  onApplicationBootstrap(): void {
    void this.prune();
    this.timer = setInterval(() => {
      void this.prune();
    }, RETENTION_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async prune(): Promise<void> {
    try {
      await this.deadLetters.purge({
        failedBefore: new Date(Date.now() - DEAD_LETTER_RETENTION_MS),
      });
      await this.inbox.prune(INBOX_RETENTION);
    } catch (error: unknown) {
      this.logger.warn(
        `Outbox retention failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
