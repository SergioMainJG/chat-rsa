import type { RedisClient, SQL } from 'bun';

import type { AppConfig } from './shared/config/env.config.ts';
import type { Logger } from './shared/domain/logger.ts';
import type { MessagingServerDependencies } from './shared/http/app.server.ts';
import type { PasswordHasher, TokenIssuer } from './user/domain/user.security.ts';

import { HistoryUseCase } from './messaging/application/messaging.history.use-case.ts';
import {
  FetchSenderKeysUseCase,
  ListRoomKeysUseCase,
  PublishIdentityKeyUseCase,
  StoreSenderKeysUseCase,
} from './messaging/application/messaging.keys.use-case.ts';
import { ReceiptUseCase } from './messaging/application/messaging.receipt.use-case.ts';
import { ListReceiptsUseCase } from './messaging/application/messaging.receipts-list.use-case.ts';
import {
  AddMemberUseCase,
  CreateRoomUseCase,
  LeaveRoomUseCase,
  ListRoomMembersUseCase,
  ListRoomsUseCase,
} from './messaging/application/messaging.rooms.use-case.ts';
import { SendMessageUseCase } from './messaging/application/messaging.send-message.use-case.ts';
import {
  PostgresKeyDirectory,
  PostgresSenderKeyRepository,
} from './messaging/infrastructure/messaging.keys.postgresql.ts';
import { PostgresMemberDirectory } from './messaging/infrastructure/messaging.members.postgresql.ts';
import { PostgresMessageRepository } from './messaging/infrastructure/messaging.messages.postgresql.ts';
import { PostgresReceiptRepository } from './messaging/infrastructure/messaging.receipts.postgresql.ts';
import { PostgresRoomRepository } from './messaging/infrastructure/messaging.rooms.postgresql.ts';
import { createMessagingController } from './messaging/presentation/messaging.controller.ts';
import { createSocketGateway } from './messaging/presentation/messaging.socket.gateway.ts';
import { createGuards } from './shared/http/http.guard.ts';
import { ValkeyRateLimiter } from './shared/rate-limit/rate-limit.valkey.ts';
import { LookupUserUseCase } from './user/application/user.lookup.use-case.ts';
import { RefreshUseCase } from './user/application/user.refresh.use-case.ts';
import { SignInUseCase } from './user/application/user.sign-in.use-case.ts';
import {
  RevocationAwareTokenVerifier,
  SignOutUseCase,
} from './user/application/user.sign-out.use-case.ts';
import { SignUpUseCase } from './user/application/user.sign-up.use-case.ts';
import { PostgresUserDatasource } from './user/infrastructure/user.datasource.postgresql.ts';
import { WorkerPasswordStrengthMeter } from './user/infrastructure/user.password-strength.ts';
import { UserRepositoryImpl } from './user/infrastructure/user.repository.impl.ts';
import {
  JoseTokenVerifier,
  TOKEN_LIFETIME_SECONDS,
} from './user/infrastructure/user.security.jose.ts';
import { ValkeySessionRevocations } from './user/infrastructure/user.session-revocations.valkey.ts';
import {
  type AuthController,
  createAuthController,
  createRefreshController,
  createSignOutController,
  createUserController,
} from './user/presentation/user.controller.ts';

export type AppAdapters = {
  readonly cache: RedisClient;
  readonly config: Pick<
    AppConfig,
    'appOrigins' | 'jwtSecret' | 'rateLimit' | 'sessionMaxAgeSeconds' | 'trustedProxyIps'
  >;
  readonly hasher: PasswordHasher;
  readonly logger: Logger;
  readonly sql: SQL;
  readonly tokens: TokenIssuer;
};

export type AppComposition = {
  readonly auth: AuthController;
  readonly messaging: MessagingServerDependencies;
  /** The sign-up's password strength worker; `main.ts` closes it on shutdown. */
  readonly passwordStrength: WorkerPasswordStrengthMeter;
};

/** Wires every feature's use cases to its adapters. Shared by `main.ts` and the e2e tests. */
export function composeApp({
  cache,
  config,
  hasher,
  logger,
  sql,
  tokens,
}: AppAdapters): AppComposition {
  const users = new UserRepositoryImpl(new PostgresUserDatasource(sql));
  // A minute past one token lifetime: a refresh that passed its check just before the sign-out
  // signs its token in the same second, and `exp` is rounded to whole seconds.
  const revocations = new ValkeySessionRevocations(cache, TOKEN_LIFETIME_SECONDS + 60);
  const verifier = new RevocationAwareTokenVerifier(
    new JoseTokenVerifier(config.jwtSecret),
    revocations,
  );
  const rooms = new PostgresRoomRepository(sql);
  const messages = new PostgresMessageRepository(sql);
  const receipts = new PostgresReceiptRepository(sql);
  const keys = new PostgresKeyDirectory(sql);
  const senderKeys = new PostgresSenderKeyRepository(sql);
  const listRooms = new ListRoomsUseCase(rooms);
  const limiter = new ValkeyRateLimiter(cache);
  const passwordStrength = new WorkerPasswordStrengthMeter();

  const gateway = createSocketGateway({
    listRooms,
    logger,
    origins: config.appOrigins,
    receipt: new ReceiptUseCase(rooms, messages, receipts),
    rooms,
    sendMessage: new SendMessageUseCase(rooms, messages),
    // As long as the revocation itself: by then every token of the session has expired.
    signedOutMemoryMs: (TOKEN_LIFETIME_SECONDS + 60) * 1000,
    verifier,
  });

  return {
    auth: createAuthController(
      {
        signIn: new SignInUseCase(users, hasher, tokens, {
          limiter,
          policy: config.rateLimit.signin,
        }),
        signUp: new SignUpUseCase(users, hasher, tokens, passwordStrength),
      },
      logger,
      TOKEN_LIFETIME_SECONDS,
    ),
    messaging: {
      controller: createMessagingController({
        events: gateway.events,
        logger,
        useCases: {
          addMember: new AddMemberUseCase(rooms),
          createRoom: new CreateRoomUseCase(rooms),
          fetchSenderKeys: new FetchSenderKeysUseCase(rooms, senderKeys),
          history: new HistoryUseCase(rooms, messages),
          leaveRoom: new LeaveRoomUseCase(rooms),
          listReceipts: new ListReceiptsUseCase(rooms, receipts),
          listRoomKeys: new ListRoomKeysUseCase(rooms, keys),
          listRoomMembers: new ListRoomMembersUseCase(rooms, new PostgresMemberDirectory(sql)),
          listRooms,
          publishIdentityKey: new PublishIdentityKeyUseCase(keys),
          storeSenderKeys: new StoreSenderKeysUseCase(rooms, senderKeys),
        },
      }),
      gateway,
      guards: createGuards({
        limiter,
        logger,
        origins: config.appOrigins,
        policies: config.rateLimit,
        trustedProxyIps: config.trustedProxyIps,
        verifier,
      }),
      refresh: createRefreshController(
        new RefreshUseCase(
          verifier,
          users,
          tokens,
          { sessionMaxAgeSeconds: config.sessionMaxAgeSeconds },
          (sessionId, expiresAt) => {
            gateway.renewSession(sessionId, expiresAt);
          },
        ),
        logger,
        TOKEN_LIFETIME_SECONDS,
      ),
      signOut: createSignOutController(
        new SignOutUseCase(verifier, revocations, (sessionId) => {
          gateway.closeSession(sessionId);
        }),
        logger,
      ),
      users: createUserController({ lookup: new LookupUserUseCase(users) }, logger),
    },
    passwordStrength,
  };
}
