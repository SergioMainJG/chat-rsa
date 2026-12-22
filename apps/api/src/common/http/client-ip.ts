import { isIP } from 'node:net';

/**
 * The client address, as the legacy guard resolves it: the socket peer, unless the peer is one of
 * `TRUSTED_PROXY_IPS` and `CF-Connecting-IP` holds a valid IP, which is used instead.
 * `X-Forwarded-For` is never read. IPv4-mapped IPv6 addresses are reported as IPv4.
 */
export function resolveClientIp(
  peer: string,
  cfConnectingIp: unknown,
  trustedProxies: ReadonlySet<string>,
): string {
  const direct = normalizeIp(peer);
  if (!trustedProxies.has(direct) || typeof cfConnectingIp !== 'string') {
    return direct;
  }
  const forwarded = normalizeIp(cfConnectingIp.trim());
  return isIP(forwarded) === 0 ? direct : forwarded;
}

/** `TRUSTED_PROXY_IPS` (comma-separated) as a set of normalized addresses. */
export function parseTrustedProxies(raw?: string): ReadonlySet<string> {
  if (!raw) {
    return new Set();
  }
  return new Set(
    raw
      .split(',')
      .map((entry) => normalizeIp(entry.trim()))
      .filter((entry) => entry.length > 0),
  );
}

function normalizeIp(ip: string): string {
  return ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
}
