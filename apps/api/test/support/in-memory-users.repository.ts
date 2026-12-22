import type { PublicUser } from '@chat-rsa/contracts/auth';

import { ConflictException } from '@nestjs/common';

import type { CreateUserInput, UsersRepository } from '../../src/auth/users.repository.js';
import type { UserRow } from '../../src/database/schema.js';

/** `UsersRepository` kept in memory, so e2e tests can read and seed stored password hashes. */
export class InMemoryUsersRepository implements UsersRepository {
  private nextId: number;
  private readonly rows = new Map<number, UserRow>();

  /**
   * `firstId` lets a test pick ids no earlier run used, for state keyed by user id that outlives
   * the process (rate-limit buckets in Valkey).
   */
  constructor(firstId = 1) {
    this.nextId = firstId;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory fake of an async port
  async create(input: CreateUserInput): Promise<PublicUser> {
    for (const existing of this.rows.values()) {
      if (existing.name === input.name) {
        throw new ConflictException('User already exists');
      }
    }
    const id = this.nextId;
    this.nextId += 1;
    this.rows.set(id, {
      id,
      name: input.name,
      password: input.passwordHash,
      termsAcceptedAt: new Date(),
      termsVersion: input.termsVersion,
    });
    return { id, name: input.name };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory fake of an async port
  async findById(id: number): Promise<null | UserRow> {
    return this.rows.get(id) ?? null;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory fake of an async port
  async findByName(name: string): Promise<null | UserRow> {
    for (const row of this.rows.values()) {
      if (row.name === name) {
        return row;
      }
    }
    return null;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- in-memory fake of an async port
  async updatePasswordHash(id: number, passwordHash: string): Promise<void> {
    const row = this.rows.get(id);
    if (row) {
      this.rows.set(id, { ...row, password: passwordHash });
    }
  }
}
