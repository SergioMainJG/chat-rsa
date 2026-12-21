import type { PublicUser } from '@chat-rsa/contracts/auth';

import {
  AuthenticationError,
  AuthenticationProvider,
  AuthenticationRegistry,
  type AuthenticationResult,
} from '@nestjs/authentication';
import { type ExecutionContext, Inject, Injectable } from '@nestjs/common';

import { SessionTokenService, type VerifiedSessionToken } from './session-token.service.js';
import { USERS_REPOSITORY, type UsersRepository } from './users.repository.js';

@Injectable()
export class SessionJwtProvider extends AuthenticationProvider<PublicUser, VerifiedSessionToken> {
  constructor(
    private readonly tokens: SessionTokenService,
    @Inject(USERS_REPOSITORY) private readonly users: UsersRepository,
    registry: AuthenticationRegistry,
  ) {
    super();
    registry.registerProvider(this);
  }

  async authenticate(
    context: ExecutionContext,
  ): Promise<AuthenticationResult<PublicUser, VerifiedSessionToken> | null> {
    const token = this.tokens.extractToken(
      this.header(context, 'authorization'),
      this.header(context, 'cookie'),
    );
    if (!token) {
      return null;
    }

    const verified = await this.tokens.verifyToken(token);
    if (!verified) {
      throw new AuthenticationError('Invalid or expired token');
    }

    const row = await this.users.findById(verified.userId);
    if (!row) {
      throw new AuthenticationError('Invalid or expired token');
    }

    return {
      session: verified,
      user: { id: row.id, name: row.name },
    };
  }

  challenge(): string {
    return 'Bearer';
  }
}
