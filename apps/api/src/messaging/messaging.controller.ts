import type { PublicUser } from '@chat-rsa/contracts/auth';
import type {
  HistoryPage,
  IdentityKeyView,
  MessageView,
  RoomSummary,
  SenderKeyEnvelopeView,
} from '@chat-rsa/contracts/messaging';
import type { Request } from 'express';

import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { Idempotent } from '@nestjs/idempotency';

import type { ReceiptView } from './messaging.repository.js';

import { MessagingService } from './messaging.service.js';

@Controller()
export class MessagingController {
  constructor(private readonly messaging: MessagingService) {}

  @Can.Anyone()
  @HttpCode(HttpStatus.CREATED)
  @Post('rooms/:roomId/members')
  async addMember(
    @CurrentUser() user: PublicUser,
    @Param('roomId') roomId: string,
    @Body() body: unknown,
  ): Promise<RoomSummary> {
    return this.messaging.addMember(user.id, roomId, body);
  }

  @Can.Anyone()
  @HttpCode(HttpStatus.CREATED)
  @Post('rooms')
  async createRoom(@CurrentUser() user: PublicUser, @Body() body: unknown): Promise<RoomSummary> {
    return this.messaging.createRoom(user.id, body);
  }

  @Can.Anyone()
  @Get('rooms/:roomId/keys')
  async listIdentityKeys(
    @CurrentUser() user: PublicUser,
    @Param('roomId') roomId: string,
    @Req() req: Request,
  ): Promise<IdentityKeyView[]> {
    assertNoQueryParams(req);
    return this.messaging.listIdentityKeys(user.id, roomId);
  }

  @Can.Anyone()
  @Get('rooms/:roomId/members')
  async listMembers(
    @CurrentUser() user: PublicUser,
    @Param('roomId') roomId: string,
    @Req() req: Request,
  ): Promise<PublicUser[]> {
    assertNoQueryParams(req);
    return this.messaging.listMembers(user.id, roomId);
  }

  @Can.Anyone()
  @Get('rooms/:roomId/messages')
  async listMessages(
    @CurrentUser() user: PublicUser,
    @Param('roomId') roomId: string,
    @Query() query: Record<string, unknown>,
  ): Promise<HistoryPage> {
    return this.messaging.listMessages(user.id, roomId, query);
  }

  @Can.Anyone()
  @Get('rooms/:roomId/receipts')
  async listReceipts(
    @CurrentUser() user: PublicUser,
    @Param('roomId') roomId: string,
    @Req() req: Request,
  ): Promise<ReceiptView[]> {
    assertNoQueryParams(req);
    return this.messaging.listReceipts(user.id, roomId);
  }

  @Can.Anyone()
  @Get('rooms')
  async listRooms(@CurrentUser() user: PublicUser, @Req() req: Request): Promise<RoomSummary[]> {
    assertNoQueryParams(req);
    return this.messaging.listRoomsForUser(user.id);
  }

  @Can.Anyone()
  @Get('rooms/:roomId/sender-keys')
  async listSenderKeys(
    @CurrentUser() user: PublicUser,
    @Param('roomId') roomId: string,
    @Query() query: Record<string, unknown>,
  ): Promise<SenderKeyEnvelopeView[]> {
    for (const key of Object.keys(query)) {
      if (key !== 'keyEpoch') {
        throw new BadRequestException('Unknown field');
      }
    }
    let keyEpoch: number | undefined;
    if (query['keyEpoch'] !== undefined && query['keyEpoch'] !== '') {
      const parsed = Number(query['keyEpoch']);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new BadRequestException('Invalid keyEpoch');
      }
      keyEpoch = parsed;
    }
    return this.messaging.listSenderKeyEnvelopes(user.id, roomId, keyEpoch);
  }

  @Can.Anyone()
  @HttpCode(HttpStatus.OK)
  @Put('keys/identity')
  async publishIdentityKey(
    @CurrentUser() user: PublicUser,
    @Body() body: unknown,
  ): Promise<IdentityKeyView> {
    return this.messaging.publishIdentityKey(user.id, body);
  }

  @Can.Anyone()
  @Delete('rooms/:roomId/members/me')
  @HttpCode(HttpStatus.OK)
  async removeSelf(
    @CurrentUser() user: PublicUser,
    @Param('roomId') roomId: string,
    @Req() req: Request,
  ): Promise<RoomSummary> {
    assertNoQueryParams(req);
    return this.messaging.removeSelf(user.id, roomId);
  }

  @Can.Anyone()
  @HttpCode(HttpStatus.CREATED)
  @Idempotent()
  @Post('rooms/:roomId/messages')
  async sendMessageRest(
    @CurrentUser() user: PublicUser,
    @Param('roomId') roomId: string,
    @Body() body: Record<string, unknown>,
  ): Promise<{ readonly duplicate: boolean; readonly message: MessageView }> {
    return this.messaging.sendMessage(user.id, { ...body, roomId });
  }

  @Can.Anyone()
  @HttpCode(HttpStatus.CREATED)
  @Post('rooms/:roomId/sender-keys')
  async uploadSenderKeys(
    @CurrentUser() user: PublicUser,
    @Param('roomId') roomId: string,
    @Body() body: unknown,
  ): Promise<{ readonly keyEpoch: number; readonly stored: number }> {
    return this.messaging.uploadSenderKeyEnvelopes(user.id, roomId, body);
  }
}

function assertNoQueryParams(req: Request): void {
  if (Object.keys(req.query).length > 0) {
    throw new BadRequestException('Unknown field');
  }
}
