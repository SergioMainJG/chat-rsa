import type { AuthResponse, PublicUser } from '@chat-rsa/contracts/auth';
import type { FieldError } from '@chat-rsa/contracts/error';

import { BadRequestException } from '@nestjs/common';
import { type } from 'arktype';

export const CURRENT_TERMS_VERSION = '2026-12-18';
export const MAX_NAME_LENGTH = 64;
export const MAX_PASSWORD_LENGTH = 256;
export const NAME_PATTERN = /^[\p{L}\p{N}]+$/u;

export const PublicUserSchema = type({
  id: 'number.integer > 0',
  name: 'string > 0',
}).onUndeclaredKey('delete');

export const AuthResponseSchema = type({
  user: PublicUserSchema,
}).onUndeclaredKey('delete');

export const RawCredentialsSchema = type({
  'acceptedTerms?': 'unknown',
  'name?': 'unknown',
  'password?': 'unknown',
});

export type ValidatedSignIn = {
  readonly name: string;
  readonly password: string;
};

export type ValidatedSignUp = {
  readonly acceptedTerms: true;
  readonly name: string;
  readonly password: string;
};

/** Serializes a public user through ArkType so sensitive fields (e.g. password hash) never leak. */
export function serializePublicUser(candidate: PublicUser): PublicUser {
  const result = PublicUserSchema(candidate);
  if (result instanceof type.errors) {
    throw new TypeError(`Invalid PublicUser payload: ${result.summary}`);
  }
  return result;
}

/** Serializes an auth response through ArkType. */
export function serializeAuthResponse(user: PublicUser): AuthResponse {
  const result = AuthResponseSchema({ user });
  if (result instanceof type.errors) {
    throw new TypeError(`Invalid AuthResponse payload: ${result.summary}`);
  }
  return result;
}

/** Validates sign-in payload and throws a structured 400 with exact wire error messages. */
export function validateSignInBody(raw: unknown): ValidatedSignIn {
  const body = assertJsonObject(raw);
  const errors: FieldError[] = [];

  const name = validateName(body['name'], errors);
  const password = validatePassword(body['password'], errors);

  if (errors.length > 0) {
    throw validationFailed(errors);
  }
  return { name, password };
}

/** Validates sign-up payload (excluding async strength check) with exact wire error messages. */
export function validateSignUpBody(raw: unknown): {
  errors: FieldError[];
  name: string;
  password: string;
} {
  const body = assertJsonObject(raw);
  const errors: FieldError[] = [];

  const name = validateName(body['name'], errors);
  const password = validatePassword(body['password'], errors);

  if (body['acceptedTerms'] !== true) {
    errors.push({ field: 'acceptedTerms', message: 'You must accept the terms and conditions' });
  }

  return { errors, name, password };
}

/** Builds a 400 BadRequestException matching the ErrorResponse wire contract. */
export function validationFailed(errors: readonly FieldError[]): BadRequestException {
  return new BadRequestException({
    error: 'Bad Request',
    errors,
    message: 'Validation failed',
  });
}

function assertJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new BadRequestException('Request body must be a JSON object');
  }
  const parsed = RawCredentialsSchema(raw);
  if (parsed instanceof type.errors) {
    throw new BadRequestException('Request body must be a JSON object');
  }
  return parsed;
}

function validateName(value: unknown, errors: FieldError[]): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    errors.push({ field: 'name', message: 'Name is required' });
    return '';
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_NAME_LENGTH) {
    errors.push({ field: 'name', message: 'Name must be at most 64 characters' });
    return trimmed;
  }
  if (!NAME_PATTERN.test(trimmed)) {
    errors.push({
      field: 'name',
      message: 'Name must contain only letters and numbers, without spaces',
    });
  }
  return trimmed;
}

function validatePassword(value: unknown, errors: FieldError[]): string {
  if (typeof value !== 'string' || value.length === 0) {
    errors.push({ field: 'password', message: 'Password is required' });
    return '';
  }
  if (value.length > MAX_PASSWORD_LENGTH) {
    errors.push({ field: 'password', message: 'Password must be at most 256 characters' });
  }
  return value;
}
