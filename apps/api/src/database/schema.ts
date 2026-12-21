import {
  customType,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

/** Mirrors `sql/index.sql` `users` table. */
export const users = pgTable('users', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  name: text('name').notNull().unique(),
  password: text('password').notNull(),
  termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
  termsVersion: text('terms_version'),
});

/** Mirrors `sql/index.sql` `user_identity_keys` table. */
export const userIdentityKeys = pgTable('user_identity_keys', {
  publicKey: bytea('public_key').notNull(),
  signingPublicKey: bytea('signing_public_key'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
});

/** Mirrors `sql/index.sql` `rooms` table. */
export const rooms = pgTable('rooms', {
  createdAt: timestamp('created_at', { withTimezone: true }),
  createdBy: integer('created_by')
    .notNull()
    .references(() => users.id),
  id: uuid('id').primaryKey().defaultRandom(),
  keyEpoch: integer('key_epoch').default(0).notNull(),
  memberCount: smallint('member_count').default(0).notNull(),
  name: text('name').notNull(),
});

/** Mirrors `sql/index.sql` `room_members` table. */
export const roomMembers = pgTable(
  'room_members',
  {
    joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
    lastDeliveredMessageId: uuid('last_delivered_message_id'),
    lastReadMessageId: uuid('last_read_message_id'),
    roomId: uuid('room_id')
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (table) => [primaryKey({ columns: [table.roomId, table.userId] })],
);

/** Mirrors `sql/index.sql` `sender_key_envelopes` table. */
export const senderKeyEnvelopes = pgTable(
  'sender_key_envelopes',
  {
    authTag: bytea('auth_tag').notNull(),
    ciphertext: bytea('ciphertext').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    ephemeralPublicKey: bytea('ephemeral_public_key').notNull(),
    iv: bytea('iv').notNull(),
    keyEpoch: integer('key_epoch').notNull(),
    recipientId: integer('recipient_id').notNull(),
    roomId: uuid('room_id').notNull(),
    senderId: integer('sender_id').notNull(),
    signature: bytea('signature').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.roomId, table.keyEpoch, table.senderId, table.recipientId] }),
  ],
);

/** Mirrors `sql/index.sql` `messages` table. */
export const messages = pgTable('messages', {
  authTag: bytea('auth_tag').notNull(),
  chainIndex: integer('chain_index').notNull(),
  ciphertext: bytea('ciphertext').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }),
  id: uuid('id').primaryKey().defaultRandom(),
  idempotencyKey: uuid('idempotency_key').notNull(),
  iv: bytea('iv').notNull(),
  keyEpoch: integer('key_epoch').notNull(),
  roomId: uuid('room_id')
    .notNull()
    .references(() => rooms.id, { onDelete: 'cascade' }),
  senderId: integer('sender_id')
    .notNull()
    .references(() => users.id),
  signature: bytea('signature').notNull(),
});

export type NewUserRow = typeof users.$inferInsert;
export type UserRow = typeof users.$inferSelect;

export const schema = {
  messages,
  roomMembers,
  rooms,
  senderKeyEnvelopes,
  userIdentityKeys,
  users,
};
