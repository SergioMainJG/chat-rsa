import type { FieldError } from '../../../shared/contracts/error.contract.ts';

import { ValidationError } from '../../shared/domain/app.error.ts';
import { err, ok, type Result } from '../../shared/domain/result.ts';
import { parseTermsAcceptance } from '../domain/user.terms.ts';
import { Password, UserName } from '../domain/user.value-objects.ts';

/** Raw request body: anything may arrive, so every field is validated. */
export type CredentialsInput = {
  /** Sign-up only: must be the JSON boolean `true`. Sign-in ignores it. */
  readonly acceptedTerms?: unknown;
  readonly name?: unknown;
  readonly password?: unknown;
};

export type ValidCredentials = {
  readonly name: UserName;
  readonly password: Password;
};

export type ValidSignUp = ValidCredentials & {
  /** The terms version accepted with this sign-up. */
  readonly termsVersion: string;
};

/**
 * Sign-up: a new password must also be strong, judged with the name as a user input, and the terms
 * must be accepted. Every failing field is reported at once, the terms last.
 */
export function parseSignUpCredentials(
  input: CredentialsInput,
): Result<ValidSignUp, ValidationError> {
  const credentials = combine(
    UserName.create(input.name),
    Password.create(input.password, typeof input.name === 'string' ? [input.name] : []),
  );
  const terms = parseTermsAcceptance(input.acceptedTerms);
  if (!terms.ok) {
    const errors = credentials.ok ? [] : credentials.error.errors;
    return err(new ValidationError([...errors, terms.error]));
  }
  if (!credentials.ok) {
    return credentials;
  }
  return ok({ ...credentials.value, termsVersion: terms.value });
}

/** Sign-in: the password is only compared with the stored hash, so it is not strength-checked. */
export function parseSignInCredentials(
  input: CredentialsInput,
): Result<ValidCredentials, ValidationError> {
  return combine(UserName.create(input.name), Password.forVerification(input.password));
}

/** Reports every failing field at once. */
function combine(
  name: Result<UserName, FieldError>,
  password: Result<Password, FieldError>,
): Result<ValidCredentials, ValidationError> {
  const errors: FieldError[] = [];
  if (!name.ok) {
    errors.push(name.error);
  }
  if (!password.ok) {
    errors.push(password.error);
  }

  if (!name.ok || !password.ok) {
    return err(new ValidationError(errors));
  }
  return ok({ name: name.value, password: password.value });
}
