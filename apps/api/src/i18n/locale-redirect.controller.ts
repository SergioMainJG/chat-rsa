import type { Request, Response } from 'express';

import {
  isLocale,
  LOCALE_COOKIE,
  LOCALE_QUERY,
  localePath,
  negotiateLocale,
  type Page,
} from '@chat-rsa/contracts/i18n';
import { Public } from '@nestjs/authentication';
import { Controller, Get, Req, RequestMethod, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { Env } from '../config/env.config.js';

const LOCALE_COOKIE_MAX_AGE = 31_536_000;

/** Unprefixed page routes excluded from the `/api` global prefix. */
export const UNPREFIXED_PAGE_ROUTES = [
  { method: RequestMethod.GET, path: '/' },
  { method: RequestMethod.GET, path: '/sign-in' },
  { method: RequestMethod.GET, path: '/sign-up' },
  { method: RequestMethod.GET, path: '/chat' },
  { method: RequestMethod.GET, path: '/privacy' },
  { method: RequestMethod.GET, path: '/terms' },
];

@Controller()
@Public()
export class LocaleRedirectController {
  constructor(private readonly config: ConfigService<Env, true>) {}

  @Get('chat')
  redirectChat(@Req() req: Request, @Res() res: Response): void {
    this.redirect(req, res, 'chat');
  }

  @Get()
  redirectHome(@Req() req: Request, @Res() res: Response): void {
    this.redirect(req, res, 'home');
  }

  @Get('privacy')
  redirectPrivacy(@Req() req: Request, @Res() res: Response): void {
    this.redirect(req, res, 'privacy');
  }

  @Get('sign-in')
  redirectSignIn(@Req() req: Request, @Res() res: Response): void {
    this.redirect(req, res, 'sign-in');
  }

  @Get('sign-up')
  redirectSignUp(@Req() req: Request, @Res() res: Response): void {
    this.redirect(req, res, 'sign-up');
  }

  @Get('terms')
  redirectTerms(@Req() req: Request, @Res() res: Response): void {
    this.redirect(req, res, 'terms');
  }

  private redirect(req: Request, res: Response, page: Page): void {
    const url = new URL(req.originalUrl, 'http://localhost');
    const explicit = url.searchParams.get(LOCALE_QUERY);
    const chosen = isLocale(explicit) ? explicit : undefined;
    const locale =
      chosen ??
      negotiateLocale(
        readCookie(req.headers.cookie, LOCALE_COOKIE) ?? null,
        typeof req.headers['accept-language'] === 'string' ? req.headers['accept-language'] : null,
      );

    url.searchParams.delete(LOCALE_QUERY);
    const location = `${localePath(locale, page)}${url.search}`;

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Cookie, Accept-Language');

    if (chosen) {
      const secure =
        this.config.get('NODE_ENV', { infer: true }) === 'production' ? '; Secure' : '';
      res.setHeader(
        'Set-Cookie',
        `${LOCALE_COOKIE}=${chosen}; Path=/; Max-Age=${LOCALE_COOKIE_MAX_AGE}${secure}; SameSite=Lax`,
      );
    }

    res.redirect(302, location);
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
