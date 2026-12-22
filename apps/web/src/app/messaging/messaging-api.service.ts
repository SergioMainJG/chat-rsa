import type { PublicUser } from '@chat-rsa/contracts/auth';
import type {
  HistoryPage,
  IdentityKeyView,
  MessageView,
  PublishIdentityRequest,
  RoomSummary,
  SenderKeyEnvelopeView,
} from '@chat-rsa/contracts/messaging';

import { HttpClient } from '@angular/common/http';
import { inject, Service } from '@angular/core';
import { firstValueFrom } from 'rxjs';

export type RoomReceiptView = {
  readonly delivered: null | string;
  readonly read: null | string;
  readonly userId: number;
};

@Service()
export class MessagingApiService {
  private readonly http = inject(HttpClient);

  async addMember(roomId: string, userId: number): Promise<RoomSummary> {
    return firstValueFrom(
      this.http.post<RoomSummary>(
        `/api/rooms/${roomId}/members`,
        { userId },
        { withCredentials: true },
      ),
    );
  }

  async createRoom(name: string, memberIds: readonly number[]): Promise<RoomSummary> {
    return firstValueFrom(
      this.http.post<RoomSummary>('/api/rooms', { memberIds, name }, { withCredentials: true }),
    );
  }

  async leaveRoom(roomId: string): Promise<RoomSummary> {
    return firstValueFrom(
      this.http.delete<RoomSummary>(`/api/rooms/${roomId}/members/me`, { withCredentials: true }),
    );
  }

  async listIdentityKeys(roomId: string): Promise<IdentityKeyView[]> {
    return firstValueFrom(
      this.http.get<IdentityKeyView[]>(`/api/rooms/${roomId}/keys`, { withCredentials: true }),
    );
  }

  async listMembers(roomId: string): Promise<PublicUser[]> {
    return firstValueFrom(
      this.http.get<PublicUser[]>(`/api/rooms/${roomId}/members`, { withCredentials: true }),
    );
  }

  async listMessages(roomId: string, before?: string): Promise<HistoryPage> {
    const query = before ? `?before=${encodeURIComponent(before)}` : '';
    return firstValueFrom(
      this.http.get<HistoryPage>(`/api/rooms/${roomId}/messages${query}`, {
        withCredentials: true,
      }),
    );
  }

  async listReceipts(roomId: string): Promise<RoomReceiptView[]> {
    return firstValueFrom(
      this.http.get<RoomReceiptView[]>(`/api/rooms/${roomId}/receipts`, {
        withCredentials: true,
      }),
    );
  }

  async listRooms(): Promise<RoomSummary[]> {
    return firstValueFrom(this.http.get<RoomSummary[]>('/api/rooms', { withCredentials: true }));
  }

  async listSenderKeys(roomId: string, keyEpoch?: number): Promise<SenderKeyEnvelopeView[]> {
    const query = keyEpoch === undefined ? '' : `?keyEpoch=${keyEpoch}`;
    return firstValueFrom(
      this.http.get<SenderKeyEnvelopeView[]>(`/api/rooms/${roomId}/sender-keys${query}`, {
        withCredentials: true,
      }),
    );
  }

  async lookupUser(name: string): Promise<PublicUser> {
    return firstValueFrom(
      this.http.get<PublicUser>(`/api/users/${encodeURIComponent(name)}`, {
        withCredentials: true,
      }),
    );
  }

  async publishIdentityKey(payload: PublishIdentityRequest): Promise<IdentityKeyView> {
    return firstValueFrom(
      this.http.put<IdentityKeyView>('/api/keys/identity', payload, { withCredentials: true }),
    );
  }

  async sendMessageRest(
    roomId: string,
    payload: Omit<MessageView, 'createdAt' | 'id' | 'roomId' | 'senderId'>,
  ): Promise<{ readonly duplicate: boolean; readonly message: MessageView }> {
    return firstValueFrom(
      this.http.post<{ readonly duplicate: boolean; readonly message: MessageView }>(
        `/api/rooms/${roomId}/messages`,
        payload,
        {
          headers: { 'Idempotency-Key': payload.idempotencyKey },
          withCredentials: true,
        },
      ),
    );
  }

  async uploadSenderKeys(
    roomId: string,
    keyEpoch: number,
    envelopes: ReadonlyArray<Omit<SenderKeyEnvelopeView, 'keyEpoch' | 'roomId' | 'senderId'>>,
  ): Promise<{ readonly keyEpoch: number; readonly stored: number }> {
    // Strip extra fields (such as roomId/keyEpoch from SenderKeyEnvelopeUpload) so strict
    // backend validation (`onUndeclaredKey('reject')`) accepts the payload.
    const wireEnvelopes = envelopes.map((env) => ({
      authTag: env.authTag,
      ciphertext: env.ciphertext,
      ephemeralPublicKey: env.ephemeralPublicKey,
      iv: env.iv,
      recipientId: env.recipientId,
      signature: env.signature,
    }));
    return firstValueFrom(
      this.http.post<{ readonly keyEpoch: number; readonly stored: number }>(
        `/api/rooms/${roomId}/sender-keys`,
        { envelopes: wireEnvelopes, keyEpoch },
        { withCredentials: true },
      ),
    );
  }
}
