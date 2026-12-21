import type { AuthResponse, PublicUser } from '@chat-rsa/contracts/auth';
import type { Request, Response } from 'express';

import { Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { AuthService } from './auth.service.js';
import { SessionTokenService } from './session-token.service.js';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly tokens: SessionTokenService,
  ) {}

  @HttpCode(HttpStatus.OK)
  @Post('refresh')
  @Public()
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse> {
    const token = this.tokens.extractToken(req.headers.authorization, req.headers.cookie);
    const result = await this.auth.refresh(token);
    this.tokens.setSessionCookies(res, result.token, result.expiresAt);
    return result.response;
  }

  @HttpCode(HttpStatus.OK)
  @Post('sign-in')
  @Public()
  @Throttle({ default: { limit: 10, ttl: 30_000 } })
  async signIn(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse> {
    const result = await this.auth.signIn(body);
    this.tokens.setSessionCookies(res, result.token, result.expiresAt);
    return result.response;
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('sign-out')
  @Public()
  async signOut(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const token = this.tokens.extractToken(req.headers.authorization, req.headers.cookie);
    try {
      await this.auth.signOut(token);
    } finally {
      // Always expire both session cookies, even if the token was missing or expired.
      this.tokens.clearSessionCookies(res);
    }
  }

  @HttpCode(HttpStatus.CREATED)
  @Post('sign-up')
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async signUp(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AuthResponse> {
    const result = await this.auth.signUp(body);
    this.tokens.setSessionCookies(res, result.token, result.expiresAt);
    return result.response;
  }
}

@Controller('users')
export class UsersController {
  constructor(private readonly auth: AuthService) {}

  @Can.Anyone()
  @Get(':name')
  async findByName(@Param('name') name: string, @Req() req: Request): Promise<PublicUser> {
    if (Object.keys(req.query).length > 0) {
      throw new BadRequestException('Unknown field');
    }
    return this.auth.lookupByName(name);
  }
}
