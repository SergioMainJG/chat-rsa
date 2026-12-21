import { Module } from '@nestjs/common';

import { AuthController, UsersController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { PasswordStrengthService } from './password-strength.service.js';
import { SessionJwtProvider } from './session-jwt.provider.js';
import { SessionTokenService } from './session-token.service.js';
import { DrizzleUsersRepository, USERS_REPOSITORY } from './users.repository.js';

@Module({
  controllers: [AuthController, UsersController],
  exports: [AuthService, SessionTokenService, USERS_REPOSITORY],
  providers: [
    AuthService,
    PasswordStrengthService,
    SessionJwtProvider,
    SessionTokenService,
    { provide: USERS_REPOSITORY, useClass: DrizzleUsersRepository },
  ],
})
export class AuthModule {}
