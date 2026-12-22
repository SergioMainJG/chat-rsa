import type { AuthResponse, PublicUser } from '@chat-rsa/contracts/auth';

import { PasswordHasher } from '@nestjs/authentication';
import { Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';

import type { Env } from '../config/env.config.js';

import {
  AUTH_EVENTS,
  type SessionRenewedEvent,
  type SessionRevokedEvent,
} from '../messaging/messaging.events.js';
import {
  CURRENT_TERMS_VERSION,
  serializeAuthResponse,
  serializePublicUser,
  validateSignInBody,
  validateSignUpBody,
  validationFailed,
} from './auth.schemas.js';
import { PasswordStrengthService } from './password-strength.service.js';
import { SessionTokenService } from './session-token.service.js';
import { USERS_REPOSITORY, type UsersRepository } from './users.repository.js';

export type IssuedAuthResult = {
  readonly expiresAt: number;
  readonly response: AuthResponse;
  readonly token: string;
};

@Injectable()
export class AuthService {
  constructor(
    @Inject(USERS_REPOSITORY) private readonly users: UsersRepository,
    private readonly hasher: PasswordHasher,
    private readonly strength: PasswordStrengthService,
    private readonly tokens: SessionTokenService,
    private readonly config: ConfigService<Env, true>,
    private readonly events: EventEmitter2,
  ) {}

  async lookupByName(name: string): Promise<PublicUser> {
    const row = await this.users.findByName(name);
    if (!row) {
      throw new NotFoundException('User not found');
    }
    return serializePublicUser({ id: row.id, name: row.name });
  }

  async refresh(token: string | undefined): Promise<IssuedAuthResult> {
    if (!token) {
      throw new UnauthorizedException('Missing or invalid token');
    }
    const verified = await this.tokens.verifyToken(token);
    if (!verified) {
      throw new UnauthorizedException('Invalid or expired token');
    }

    const maxAge = this.config.get('SESSION_MAX_AGE_SECONDS', { infer: true });
    const now = Math.floor(Date.now() / 1000);
    if (now - verified.sessionStartedAt > maxAge) {
      await this.tokens.revoke(verified.sessionId);
      const revoked: SessionRevokedEvent = { sessionId: verified.sessionId };
      this.events.emit(AUTH_EVENTS.SESSION_REVOKED, revoked);
      throw new UnauthorizedException('Invalid or expired token');
    }

    const row = await this.users.findById(verified.userId);
    if (row?.id !== verified.userId) {
      throw new UnauthorizedException('Invalid or expired token');
    }

    const user = serializePublicUser({ id: row.id, name: row.name });
    const issued = await this.tokens.issueToken(user, {
      sessionId: verified.sessionId,
      sessionStartedAt: verified.sessionStartedAt,
    });
    const renewed: SessionRenewedEvent = {
      expiresAt: issued.expiresAt,
      sessionId: verified.sessionId,
    };
    this.events.emit(AUTH_EVENTS.SESSION_RENEWED, renewed);
    return {
      expiresAt: issued.expiresAt,
      response: serializeAuthResponse(user),
      token: issued.token,
    };
  }

  async signIn(rawBody: unknown): Promise<IssuedAuthResult> {
    const { name, password } = validateSignInBody(rawBody);
    const found = await this.users.findByName(name);
    const valid = await this.hasher.verify(password, found?.password);

    if (!found || !valid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    if (this.hasher.needsRehash(found.password)) {
      const upgraded = await this.hasher.hash(password);
      await this.users.updatePasswordHash(found.id, upgraded);
    }

    const user = serializePublicUser({ id: found.id, name: found.name });
    const issued = await this.tokens.issueToken(user);
    return {
      expiresAt: issued.expiresAt,
      response: serializeAuthResponse(user),
      token: issued.token,
    };
  }

  async signOut(token: string | undefined): Promise<void> {
    if (!token) {
      throw new UnauthorizedException('Missing or invalid token');
    }
    const verified = await this.tokens.verifyToken(token);
    if (!verified) {
      throw new UnauthorizedException('Invalid or expired token');
    }
    await this.tokens.revoke(verified.sessionId);
    const revoked: SessionRevokedEvent = { sessionId: verified.sessionId };
    this.events.emit(AUTH_EVENTS.SESSION_REVOKED, revoked);
  }

  async signUp(rawBody: unknown): Promise<IssuedAuthResult> {
    const { errors, name, password } = validateSignUpBody(rawBody);

    const hasPasswordError = errors.some((entry) => entry.field === 'password');
    if (!hasPasswordError && !this.strength.isStrongEnough(password, name)) {
      errors.push({ field: 'password', message: 'Password is too weak' });
    }

    if (errors.length > 0) {
      throw validationFailed(errors);
    }

    const passwordHash = await this.hasher.hash(password);
    const created = await this.users.create({
      name,
      passwordHash,
      termsVersion: CURRENT_TERMS_VERSION,
    });

    const user = serializePublicUser(created);
    const issued = await this.tokens.issueToken(user);
    return {
      expiresAt: issued.expiresAt,
      response: serializeAuthResponse(user),
      token: issued.token,
    };
  }
}
