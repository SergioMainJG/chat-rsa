import { SESSION_HINT_COOKIE } from '@chat-rsa/contracts/auth';

const EPOCH_SECONDS = /^\d{1,12}$/u;

/** Returns true when the non-HttpOnly session hint cookie indicates a live session. */
export function hasLiveSessionHint(
  cookieHeader: string = typeof document === 'undefined' ? '' : document.cookie,
  nowMs: number = Date.now(),
): boolean {
  const hint = readCookie(cookieHeader, SESSION_HINT_COOKIE);
  if (!hint || !EPOCH_SECONDS.test(hint)) {
    return false;
  }
  return Number(hint) * 1000 > nowMs;
}

/**
 * Expires the client-side session hint cookie immediately (e.g. after 401 or sign-out). Over HTTPS
 * it carries `Secure`, like the cookie the server set, so the browser matches and replaces it.
 */
export function clearSessionHint(
  protocol: string = typeof location === 'undefined' ? '' : location.protocol,
): void {
  if (typeof document === 'undefined') {
    return;
  }
  const secure = protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Strict${secure}`;
}

function readCookie(cookieHeader: string, name: string): string | undefined {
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
