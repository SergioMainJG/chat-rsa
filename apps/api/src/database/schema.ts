import { integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** Mirrors `sql/index.sql` `users` table. */
export const users = pgTable('users', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  name: text('name').notNull().unique(),
  password: text('password').notNull(),
  termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
  termsVersion: text('terms_version'),
});

export type NewUserRow = typeof users.$inferInsert;
export type UserRow = typeof users.$inferSelect;

export const schema = { users };
