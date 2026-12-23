import type { FieldError } from '../../../shared/contracts/error.contract.ts';

import { err, ok, type Result } from '../../shared/domain/result.ts';

/**
 * The version of the terms and conditions a new user accepts: the last-updated date of the terms
 * pages (`src/frontend/legal/terms.*.html`, `data-terms-version`). Bump both together.
 */
export const CURRENT_TERMS_VERSION = '2026-12-18';

/** Only the JSON boolean `true` accepts the terms; a missing value, `"true"` or `1` does not. */
export function parseTermsAcceptance(value: unknown): Result<string, FieldError> {
  return value === true
    ? ok(CURRENT_TERMS_VERSION)
    : err({ field: 'acceptedTerms', message: 'You must accept the terms and conditions' });
}
