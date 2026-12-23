import { describe, expect, test } from 'bun:test';

import type {
  AddMemberRequest,
  CreateRoomRequest,
  MessageView,
  RoomReceiptView,
  SenderKeyEnvelopeInput,
  SendMessageRequest,
  SendMessageResponse,
  UploadSenderKeysRequest,
  UploadSenderKeysResponse,
} from './messaging.contract.ts';

/** Compile-time checks: `typecheck` fails when the contract drifts from these shapes. */
export type ContractShapes = [
  Expect<
    Equal<RoomReceiptView, { readonly delivered: null | string; readonly read: null | string; readonly userId: number }>
  >,
  Expect<Equal<AddMemberRequest, { readonly userId: number }>>,
  Expect<Equal<CreateRoomRequest, { readonly memberIds: readonly number[]; readonly name: string }>>,
  Expect<Equal<SendMessageResponse, { readonly duplicate: boolean; readonly message: MessageView }>>,
  Expect<Equal<UploadSenderKeysResponse, { readonly keyEpoch: number; readonly stored: number }>>,
  Expect<Equal<UploadSenderKeysRequest['envelopes'], readonly SenderKeyEnvelopeInput[]>>,
  Expect<
    Equal<
      keyof SenderKeyEnvelopeInput,
      'authTag' | 'ciphertext' | 'ephemeralPublicKey' | 'iv' | 'recipientId' | 'signature'
    >
  >,
  Expect<
    Equal<
      keyof SendMessageRequest,
      'authTag' | 'chainIndex' | 'ciphertext' | 'idempotencyKey' | 'iv' | 'keyEpoch' | 'signature'
    >
  >,
];

/** Exact type equality (readonly and optional modifiers included). */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the exact type-equality idiom needs the phantom T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

describe('@chat-rsa/contracts/messaging exports the REST shapes both apps import', () => {
  test('a receipt row conforms to RoomReceiptView', () => {
    const receipt: RoomReceiptView = { delivered: '0190a8f0-0000-7000-8000-000000000001', read: null, userId: 7 };
    expect(receipt).toEqual({ delivered: '0190a8f0-0000-7000-8000-000000000001', read: null, userId: 7 });
  });
});
