import type { AuthResponse, PublicUser } from '@chat-rsa/contracts/auth';

import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';

import type { Env } from '../config/env.config.js';

import { TooManyRequestsException } from '../common/http/too-many-requests.exception.js';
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
import { BoundedPasswordHasher } from './password-hasher.js';
import { PasswordStrengthService } from './password-strength.service.js';
import { SessionTokenService } from './session-token.service.js';
import { SignInThrottle } from './sign-in-throttle.service.js';
import { USERS_REPOSITORY, type UsersRepository } from './users.repository.js';

export type IssuedAuthResult = {
  readonly expiresAt: number;
  readonly response: AuthResponse;
  readonly token: string;
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @Inject(USERS_REPOSITORY) private readonly users: UsersRepository,
    private readonly hasher: BoundedPasswordHasher,
    private readonly strength: PasswordStrengthService,
    private readonly signInThrottle: SignInThrottle,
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
    // Spent before the hash is checked, for known and unknown names alike (A2).
    await this.signInThrottle.spend(name);

    const found = await this.users.findByName(name);
    // Unknown names are checked against a dummy hash, so the timing does not reveal them.
    let valid: boolean;
    try {
      valid = await this.hasher.verify(password, found?.password);
    } catch (error: unknown) {
      // Hashing at capacity (429 `Too many requests`): the password was never checked, so the
      // attempt is given back (R13). Every other outcome keeps it spent.
      if (error instanceof TooManyRequestsException) {
        await this.signInThrottle.giveBack(name);
      }
      throw error;
    }

    // Same answer for an unknown name and a wrong password, so names cannot be enumerated.
    if (!found || !valid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // A legacy argon2id hash (B2) or older scrypt parameters: store the current scheme.
    if (this.hasher.isLegacyArgon2(found.password) || this.hasher.needsRehash(found.password)) {
      await this.rehash(found.id, password);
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
    if (!hasPasswordError && !(await this.strength.isStrongEnough(password, name))) {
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

  /**
   * Replaces a stored hash while the plaintext is at hand. With every derivation slot taken the
   * sign-in still succeeds and keeps the old hash; the next sign-in tries again.
   */
  private async rehash(userId: number, password: string): Promise<void> {
    let upgraded: string;
    try {
      upgraded = await this.hasher.hash(password);
    } catch (error: unknown) {
      if (error instanceof TooManyRequestsException) {
        this.logger.warn(
          `Password rehash for user ${String(userId)} deferred: hashing at capacity`,
        );
        return;
      }
      throw error;
    }
    await this.users.updatePasswordHash(userId, upgraded);
  }
}
