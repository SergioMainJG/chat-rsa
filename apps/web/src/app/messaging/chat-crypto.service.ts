import { inject, Service, signal } from '@angular/core';

import {
  IndexedDbKeyStore,
  InMemoryKeyStore,
  type KeyStore,
} from './crypto/messaging.crypto.key-store';
import { SenderKeySession } from './crypto/messaging.crypto.session';
import { MessagingApiService } from './messaging-api.service';

@Service()
export class ChatCryptoService {
  readonly identityReady = signal(false);

  private activeUserId: null | number = null;
  private readonly api = inject(MessagingApiService);
  private session: null | SenderKeySession = null;

  /** Initializes or reuses the user-scoped E2EE SenderKeySession and publishes public identity keys. */
  async ensureSession(userId: number): Promise<SenderKeySession> {
    if (this.session && this.activeUserId === userId) {
      return this.session;
    }
    const store: KeyStore =
      typeof indexedDB === 'undefined' ? new InMemoryKeyStore() : new IndexedDbKeyStore(userId);
    const session = new SenderKeySession(store);
    await session.ensureIdentity(async (keys) => {
      await this.api.publishIdentityKey({
        publicKey: keys.publicKey,
        signingPublicKey: keys.signingPublicKey,
      });
    });
    this.session = session;
    this.activeUserId = userId;
    this.identityReady.set(true);
    return session;
  }

  reset(): void {
    this.session = null;
    this.activeUserId = null;
    this.identityReady.set(false);
  }
}
