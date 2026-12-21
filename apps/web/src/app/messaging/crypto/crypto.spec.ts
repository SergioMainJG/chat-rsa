import type { SenderKeyEnvelopeView } from '@chat-rsa/contracts/messaging';

import { InMemoryKeyStore } from './messaging.crypto.key-store';
import { type EpochMember, type PublishedIdentityKeys, SenderKeySession } from './messaging.crypto.session';

describe('Ported E2EE SenderKeySession (apps/web)', () => {
  it('encrypts and decrypts a room message end-to-end between two peers', async () => {
    const roomId = '0195f000-0000-7000-8000-000000000001';
    const keyEpoch = 1;
    const idempotencyKey = '0195f000-0000-7000-8000-000000000003';

    const alice = new SenderKeySession(new InMemoryKeyStore());
    const bob = new SenderKeySession(new InMemoryKeyStore());

    const aliceKeys: PublishedIdentityKeys[] = [];
    const bobKeys: PublishedIdentityKeys[] = [];

    await alice.ensureIdentity(async (keys) => {
      aliceKeys.push(keys);
      await Promise.resolve();
    });
    await bob.ensureIdentity(async (keys) => {
      bobKeys.push(keys);
      await Promise.resolve();
    });

    const alicePub = aliceKeys.at(0);
    const bobPub = bobKeys.at(0);
    if (!alicePub || !bobPub) {
      throw new Error('Identity keys were not published');
    }

    const aliceMember: EpochMember = {
      publicKeyBase64: alicePub.publicKey,
      signingPublicKeyBase64: alicePub.signingPublicKey,
      userId: 1,
    };
    const bobMember: EpochMember = {
      publicKeyBase64: bobPub.publicKey,
      signingPublicKeyBase64: bobPub.signingPublicKey,
      userId: 2,
    };

    const envelopes = await alice.prepareEpoch({
      keyEpoch,
      members: [aliceMember, bobMember],
      roomId,
      selfId: 1,
    });
    const uploaded: SenderKeyEnvelopeView[] = [];
    for (const env of envelopes) {
      uploaded.push({ ...env, keyEpoch, roomId, senderId: 1 });
    }

    await bob.trustIdentityKeys({ members: [aliceMember], selfId: 2 });

    const encrypted = await alice.encrypt({
      idempotencyKey,
      keyEpoch,
      roomId,
      selfId: 1,
      text: 'Hola Komwasai E2EE!',
    });

    const result = await bob.decrypt(
      {
        authTag: encrypted.authTag,
        chainIndex: encrypted.chainIndex,
        ciphertext: encrypted.ciphertext,
        createdAt: new Date().toISOString(),
        id: '0195f000-0000-7000-8000-000000000002',
        idempotencyKey,
        iv: encrypted.iv,
        keyEpoch,
        roomId,
        senderId: 1,
        signature: encrypted.signature,
      },
      async () => {
        await Promise.resolve();
        return uploaded.find((e) => e.recipientId === 2) ?? null;
      },
      2,
    );

    expect(result).toEqual({ kind: 'ok', text: 'Hola Komwasai E2EE!' });
  });
});
