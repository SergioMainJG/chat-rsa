import type { PublicUser } from '@chat-rsa/contracts/auth';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { ConflictException, Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { eq } from 'drizzle-orm';

import { type UserRow, users } from '../database/schema.js';

export const USERS_REPOSITORY = Symbol('USERS_REPOSITORY');

export type CreateUserInput = {
  readonly name: string;
  readonly passwordHash: string;
  readonly termsVersion: string;
};

export type UsersRepository = {
  create: (input: CreateUserInput) => Promise<PublicUser>;
  findById: (id: number) => Promise<null | UserRow>;
  findByName: (name: string) => Promise<null | UserRow>;
  updatePasswordHash: (id: number, passwordHash: string) => Promise<void>;
};

@Injectable()
export class DrizzleUsersRepository implements UsersRepository {
  constructor(@InjectDrizzle() private readonly db: NodePgDatabase) {}

  async create(input: CreateUserInput): Promise<PublicUser> {
    try {
      const rows = await this.db
        .insert(users)
        .values({
          name: input.name,
          password: input.passwordHash,
          termsAcceptedAt: new Date(),
          termsVersion: input.termsVersion,
        })
        .returning({ id: users.id, name: users.name });

      const created = rows.at(0);
      if (!created) {
        throw new Error('Insert returned no row');
      }
      return { id: created.id, name: created.name };
    } catch (error: unknown) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException('User already exists');
      }
      throw error;
    }
  }

  async findById(id: number): Promise<null | UserRow> {
    const rows = await this.db.select().from(users).where(eq(users.id, id)).limit(1);
    return rows.at(0) ?? null;
  }

  async findByName(name: string): Promise<null | UserRow> {
    const rows = await this.db.select().from(users).where(eq(users.name, name)).limit(1);
    return rows.at(0) ?? null;
  }

  async updatePasswordHash(id: number, passwordHash: string): Promise<void> {
    await this.db.update(users).set({ password: passwordHash }).where(eq(users.id, id));
  }
}

function isPgUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    if ('code' in current && current.code === '23505') {
      return true;
    }
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}
