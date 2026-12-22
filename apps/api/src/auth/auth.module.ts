import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { Env } from '../config/env.config.js';

import { RateLimitModule } from '../common/rate-limit/rate-limit.module.js';
import { AuthController, UsersController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { BoundedPasswordHasher, PasswordDerivationLimiter } from './password-hasher.js';
import { PasswordStrengthService } from './password-strength.service.js';
import { SessionJwtProvider } from './session-jwt.provider.js';
import { SessionTokenService } from './session-token.service.js';
import { SignInThrottle } from './sign-in-throttle.service.js';
import { DrizzleUsersRepository, USERS_REPOSITORY } from './users.repository.js';

@Module({
  controllers: [AuthController, UsersController],
  exports: [AuthService, SessionTokenService, USERS_REPOSITORY],
  // The one shared `RATE_LIMITER` (MessagingModule imports the same module, so one instance).
  imports: [RateLimitModule],
  providers: [
    AuthService,
    {
      provide: PasswordDerivationLimiter,
      useFactory: (): PasswordDerivationLimiter => new PasswordDerivationLimiter(),
    },
    {
      inject: [PasswordDerivationLimiter, ConfigService],
      provide: BoundedPasswordHasher,
      useFactory: (
        limiter: PasswordDerivationLimiter,
        config: ConfigService<Env, true>,
      ): BoundedPasswordHasher =>
        new BoundedPasswordHasher(limiter, {
          logN: config.get('AUTH_PASSWORD_LOG_N', { infer: true }),
        }),
    },
    {
      provide: PasswordStrengthService,
      useFactory: (): PasswordStrengthService => new PasswordStrengthService(),
    },
    SessionJwtProvider,
    SessionTokenService,
    SignInThrottle,
    { provide: USERS_REPOSITORY, useClass: DrizzleUsersRepository },
  ],
})
export class AuthModule {}
