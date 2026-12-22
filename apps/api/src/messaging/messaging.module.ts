import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module.js';
import { RateLimitModule } from '../common/rate-limit/rate-limit.module.js';
import { MessagingController } from './messaging.controller.js';
import { MessagingGateway } from './messaging.gateway.js';
import { DrizzleMessagingRepository, MESSAGING_REPOSITORY } from './messaging.repository.js';
import { MessagingService } from './messaging.service.js';
import { OutboxRetention } from './outbox-retention.service.js';

@Module({
  controllers: [MessagingController],
  exports: [MessagingService, MESSAGING_REPOSITORY],
  imports: [AuthModule, RateLimitModule],
  providers: [
    MessagingGateway,
    MessagingService,
    OutboxRetention,
    { provide: MESSAGING_REPOSITORY, useClass: DrizzleMessagingRepository },
  ],
})
export class MessagingModule {}
