import type { MessageView, RoomSummary } from '@chat-rsa/contracts/messaging';

export const AUTH_EVENTS = {
  SESSION_RENEWED: 'auth.session-renewed',
  SESSION_REVOKED: 'auth.session-revoked',
} as const;

export const MESSAGING_EVENTS = {
  MEMBERS_CHANGED: 'messaging.members-changed',
  MESSAGE_CREATED: 'messaging.message-created',
  SENDER_KEYS_AVAILABLE: 'messaging.sender-keys-available',
} as const;

export type MembersChangedEvent = {
  readonly addedUserId: null | number;
  readonly removedUserId: null | number;
  readonly room: RoomSummary;
};

/**
 * The outbox payload of `MESSAGE_CREATED`, written in the message's own transaction and published
 * by the outbox relay (A1). `excludeSocketId` is the sending socket, which already got the ack.
 */
export type MessageCreatedEvent = {
  readonly excludeSocketId: null | string;
  readonly message: MessageView;
};

export type SenderKeysAvailableEvent = {
  readonly keyEpoch: number;
  readonly roomId: string;
  readonly senderId: number;
};

export type SessionRenewedEvent = {
  readonly expiresAt: number;
  readonly sessionId: string;
};

export type SessionRevokedEvent = {
  readonly sessionId: string;
};
