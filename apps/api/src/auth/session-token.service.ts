import type { Response } from 'express';

import { type PublicUser, SESSION_COOKIE, SESSION_HINT_COOKIE } from '@chat-rsa/contracts/auth';
import { type Cache, CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { jwtVerify, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';

import type { Env } from '../config/env.config.js';

export const TOKEN_LIFETIME_SECONDS = 3600;
const REVOCATION_TTL_MS = (TOKEN_LIFETIME_SECONDS + 60) * 1000;
const REVOCATION_PREFIX = 'revoked-session:';
/**
 * `Secure` always, like the legacy app: browsers accept it over `http://localhost` and
 * `http://127.0.0.1`, so development and the Playwright run keep their sessions.
 */
const COOKIE_ATTRIBUTES = 'SameSite=Strict; Secure';

export type VerifiedSessionToken = {
  readonly expiresAt: number;
  readonly name: string;
  readonly sessionId: string;
  readonly sessionStartedAt: number;
  readonly userId: number;
};

@Injectable()
export class SessionTokenService {
  private readonly logger = new Logger(SessionTokenService.name);
  private readonly secretKey: Uint8Array;

  constructor(
    private readonly config: ConfigService<Env, true>,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {
    this.secretKey = new TextEncoder().encode(this.config.get('JWT_SECRET', { infer: true }));
  }

  /** Clears both session cookies on sign-out (always called even when the token was invalid). */
  clearSessionCookies(res: Response): void {
    const base = `Path=/; Max-Age=0; ${COOKIE_ATTRIBUTES}`;
    res.setHeader('Set-Cookie', [
      `${SESSION_COOKIE}=; HttpOnly; ${base}`,
      `${SESSION_HINT_COOKIE}=; ${base}`,
    ]);
  }

  /** Extracts a bearer token or `chat_rsa_session` cookie from raw headers. */
  extractToken(authorizationHeader?: string, cookieHeader?: string): string | undefined {
    if (authorizationHeader?.startsWith('Bearer ')) {
      const token = authorizationHeader.slice('Bearer '.length).trim();
      if (token.length > 0) {
        return token;
      }
    }
    return readCookie(cookieHeader, SESSION_COOKIE);
  }

  /**
   * Fails closed if cache/Valkey is unreachable, and logs the failure without the session id (S9
   * R21).
   */
  async isRevoked(sessionId: string): Promise<boolean> {
    try {
      const value = await this.cache.get<string>(`${REVOCATION_PREFIX}${sessionId}`);
      return value === '1';
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Session treated as revoked: revocation store failed: ${message}`);
      return true;
    }
  }

  /** Issues a signed HS256 JWT preserving `sid` and `sst` when refreshing an existing session. */
  async issueToken(
    user: PublicUser,
    existing?: { readonly sessionId: string; readonly sessionStartedAt: number },
  ): Promise<{ readonly expiresAt: number; readonly sessionId: string; readonly token: string }> {
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + TOKEN_LIFETIME_SECONDS;
    const sessionId = existing?.sessionId ?? randomUUID();
    const sessionStartedAt = existing?.sessionStartedAt ?? now;

    const token = await new SignJWT({
      name: user.name,
      sid: sessionId,
      sst: sessionStartedAt,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(String(user.id))
      .setIssuedAt(now)
      .setExpirationTime(expiresAt)
      .sign(this.secretKey);

    return { expiresAt, sessionId, token };
  }

  /** Revokes a session ID in Valkey/cache for the maximum remaining token lifetime. */
  async revoke(sessionId: string): Promise<void> {
    await this.cache.set(`${REVOCATION_PREFIX}${sessionId}`, '1', REVOCATION_TTL_MS);
  }

  /** Sets both `chat_rsa_session` (HttpOnly) and `chat_rsa_session_hint` (JS-readable expiry). */
  setSessionCookies(res: Response, token: string, expiresAt: number): void {
    const base = `Path=/; Max-Age=${TOKEN_LIFETIME_SECONDS}; ${COOKIE_ATTRIBUTES}`;
    res.setHeader('Set-Cookie', [
      `${SESSION_COOKIE}=${token}; HttpOnly; ${base}`,
      `${SESSION_HINT_COOKIE}=${expiresAt}; ${base}`,
    ]);
  }

  /** Verifies signature, expiry, required claims, and revocation status. */
  async verifyToken(token: string): Promise<null | VerifiedSessionToken> {
    try {
      const { payload } = await jwtVerify(token, this.secretKey, { algorithms: ['HS256'] });
      const userId = Number(payload.sub);
      const name = typeof payload['name'] === 'string' ? payload['name'] : '';
      const sessionId = typeof payload['sid'] === 'string' ? payload['sid'] : '';
      const sessionStartedAt = typeof payload['sst'] === 'number' ? payload['sst'] : 0;
      const expiresAt = typeof payload.exp === 'number' ? payload.exp : 0;

      if (!Number.isInteger(userId) || userId <= 0 || !name || !sessionId || !sessionStartedAt) {
        return null;
      }

      if (await this.isRevoked(sessionId)) {
        return null;
      }

      return { expiresAt, name, sessionId, sessionStartedAt, userId };
    } catch {
      return null;
    }
  }
}

function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx !== -1 && part.slice(0, idx).trim() === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return undefined;
}
