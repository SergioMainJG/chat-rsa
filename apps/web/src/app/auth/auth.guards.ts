import { inject } from '@angular/core';
import { type CanActivateFn, Router } from '@angular/router';

import { hasLiveSessionHint } from './auth-session';

/** Redirects signed-in users away from guest-only auth forms (`/sign-in`, `/sign-up`). */
export const guestOnlyGuard: CanActivateFn = () => {
  const router = inject(Router);
  return hasLiveSessionHint() ? router.createUrlTree(['/chat']) : true;
};

/** Redirects unauthenticated visitors away from member-only routes (`/chat`). */
export const authRequiredGuard: CanActivateFn = () => {
  const router = inject(Router);
  return hasLiveSessionHint() ? true : router.createUrlTree(['/sign-in']);
};
