import type { MessageView, RoomSummary } from '@chat-rsa/contracts/messaging';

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

export type MessageCreatedEvent = {
  readonly duplicate: boolean;
  readonly message: MessageView;
};

export type SenderKeysAvailableEvent = {
  readonly keyEpoch: number;
  readonly roomId: string;
  readonly senderId: number;
};
