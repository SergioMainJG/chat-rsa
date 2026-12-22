import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ThrottlerGuard } from '@nestjs/throttler';

import type { Env } from '../../config/env.config.js';

/**
 * Throttler guard that keys authenticated requests by `user:<id>` and extracts client IPs safely
 * (only honoring `CF-Connecting-IP` / `X-Forwarded-For` when the direct peer IP is in
 * `TRUSTED_PROXY_IPS`).
 */
@Injectable()
export class ProxyThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(req: Record<string, unknown>): Promise<string> {
    const { user } = req;
    if (typeof user === 'object' && user !== null && 'id' in user && typeof user.id === 'number') {
      return `user:${user.id}`;
    }

    const fallback = await super.getTracker(req);
    const directIp = normalizeIp(extractDirectIp(req) ?? fallback);
    const trustedRaw = process.env['TRUSTED_PROXY_IPS'];
    if (!trustedRaw) {
      return directIp;
    }

    const trusted = new Set(
      trustedRaw
        .split(',')
        .map((ip) => normalizeIp(ip.trim()))
        .filter((ip) => ip.length > 0),
    );
    if (!trusted.has(directIp)) {
      return directIp;
    }

    const cfIp = readHeader(req, 'cf-connecting-ip');
    if (cfIp) {
      return normalizeIp(cfIp);
    }
    const xff = readHeader(req, 'x-forwarded-for');
    if (xff) {
      const first = xff.split(',')[0]?.trim();
      if (first) {
        return normalizeIp(first);
      }
    }
    return directIp;
  }
}

export function isObserveConfigured(config?: ConfigService<Env, true>): boolean {
  const key = config
    ? config.get('OBSERVE_APP_KEY', { infer: true })
    : process.env['OBSERVE_APP_KEY'];
  const secret = config
    ? config.get('OBSERVE_APP_SECRET', { infer: true })
    : process.env['OBSERVE_APP_SECRET'];
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key !== 'YOUR_APP_KEY' &&
    typeof secret === 'string' &&
    secret.length > 0 &&
    secret !== 'YOUR_APP_SECRET'
  );
}

function extractDirectIp(req: Record<string, unknown>): null | string {
  const { ip, socket } = req;
  if (typeof ip === 'string' && ip.length > 0) {
    return ip;
  }
  if (
    typeof socket === 'object' &&
    socket !== null &&
    'remoteAddress' in socket &&
    typeof socket.remoteAddress === 'string' &&
    socket.remoteAddress.length > 0
  ) {
    return socket.remoteAddress;
  }
  return null;
}

function normalizeIp(ip: string): string {
  return ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
}

function readHeader(req: Record<string, unknown>, name: string): null | string {
  const { headers } = req;
  if (typeof headers !== 'object' || headers === null) {
    return null;
  }
  const value: unknown = Reflect.get(headers, name);
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  return null;
}
