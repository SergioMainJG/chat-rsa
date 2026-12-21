import type { AuthResponse, Credentials, PublicUser } from '@chat-rsa/contracts/auth';
import type { ErrorResponse } from '@chat-rsa/contracts/error';

import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Service, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { clearSessionHint } from './auth-session';

export class AuthFailureError extends Error {
  readonly fieldErrors: Readonly<Record<string, string>>;
  readonly status: number;

  constructor(message: string, status: number, fieldErrors: Readonly<Record<string, string>>) {
    super(message);
    this.name = 'AuthFailureError';
    this.status = status;
    this.fieldErrors = fieldErrors;
  }
}

@Service()
export class AuthService {
  readonly currentUser = signal<null | PublicUser>(null);
  private readonly http = inject(HttpClient);

  async refresh(): Promise<null | PublicUser> {
    try {
      const res = await firstValueFrom(
        this.http.post<AuthResponse>('/api/auth/refresh', {}, { withCredentials: true }),
      );
      this.currentUser.set(res.user);
      return res.user;
    } catch {
      clearSessionHint();
      this.currentUser.set(null);
      return null;
    }
  }

  async signIn(credentials: Pick<Credentials, 'name' | 'password'>): Promise<PublicUser> {
    try {
      const res = await firstValueFrom(
        this.http.post<AuthResponse>('/api/auth/sign-in', credentials, { withCredentials: true }),
      );
      this.currentUser.set(res.user);
      return res.user;
    } catch (error: unknown) {
      throw parseAuthFailure(error);
    }
  }

  async signOut(): Promise<void> {
    try {
      await firstValueFrom(
        this.http.post('/api/auth/sign-out', {}, { responseType: 'text', withCredentials: true }),
      );
    } catch {
      // Even if the session was already expired, clear local state and hint cookie.
    } finally {
      clearSessionHint();
      this.currentUser.set(null);
    }
  }

  async signUp(credentials: Credentials): Promise<PublicUser> {
    try {
      const res = await firstValueFrom(
        this.http.post<AuthResponse>('/api/auth/sign-up', credentials, { withCredentials: true }),
      );
      this.currentUser.set(res.user);
      return res.user;
    } catch (error: unknown) {
      throw parseAuthFailure(error);
    }
  }
}

export function isAuthFailure(error: unknown): error is AuthFailureError {
  return error instanceof AuthFailureError;
}

function isErrorResponse(value: unknown): value is ErrorResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'message' in value &&
    typeof value.message === 'string'
  );
}

function parseAuthFailure(error: unknown): AuthFailureError {
  if (error instanceof HttpErrorResponse) {
    const body = isErrorResponse(error.error) ? error.error : undefined;
    const fieldErrors: Record<string, string> = {};
    for (const entry of body?.errors ?? []) {
      fieldErrors[entry.field] = entry.message;
    }
    return new AuthFailureError(
      body?.message ?? 'An unexpected error occurred',
      error.status,
      fieldErrors,
    );
  }
  return new AuthFailureError('An unexpected error occurred', 0, {});
}
