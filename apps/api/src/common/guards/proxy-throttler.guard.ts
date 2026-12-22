import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ThrottlerGuard } from '@nestjs/throttler';

import type { Env } from '../../config/env.config.js';

import { parseTrustedProxies, resolveClientIp } from '../http/client-ip.js';

/**
 * Throttler guard that keys authenticated requests by `user:<id>` and others by the client IP as
 * the legacy guard resolves it (`resolveClientIp`): the socket peer, or a valid `CF-Connecting-IP`
 * when the peer is in `TRUSTED_PROXY_IPS`. `X-Forwarded-For` is never read.
 */
@Injectable()
export class ProxyThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(req: Record<string, unknown>): Promise<string> {
    const { user } = req;
    if (typeof user === 'object' && user !== null && 'id' in user && typeof user.id === 'number') {
      return `user:${user.id}`;
    }
    const peer = extractDirectIp(req) ?? (await super.getTracker(req));
    return resolveClientIp(
      peer,
      readHeader(req, 'cf-connecting-ip'),
      parseTrustedProxies(process.env['TRUSTED_PROXY_IPS']),
    );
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
