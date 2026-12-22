import type { MessageView, RoomSummary } from '@chat-rsa/contracts/messaging';

import { provideHttpClient } from '@angular/common/http';
import { signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTanStackQuery, QueryClient } from '@tanstack/angular-query';

import { AuthService } from '../../auth/auth.service';
import { ChatCryptoService } from '../../messaging/chat-crypto.service';
import { ChatOutboxService } from '../../messaging/chat-outbox.service';
import { MessagingApiService } from '../../messaging/messaging-api.service';
import { MessagingSocketService } from '../../messaging/messaging-socket.service';
import { ChatPage } from './chat.page';

describe('ChatPage', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ChatPage],
      providers: [provideHttpClient(), provideRouter([]), provideTanStackQuery(() => new QueryClient())],
    }).compileComponents();
  });

  it('creates the chat workspace with rooms sidebar and message composer', () => {
    const fixture = TestBed.createComponent(ChatPage);
    fixture.detectChanges();
    expect(fixture.componentInstance).toBeTruthy();
  });
});

const roomA: RoomSummary = {
  id: 'aaaaaaaa-0000-4000-8000-00000000000a',
  keyEpoch: 1,
  memberIds: [1, 2],
  name: 'Room A',
};
const roomB: RoomSummary = {
  id: 'bbbbbbbb-0000-4000-8000-00000000000b',
  keyEpoch: 1,
  memberIds: [2, 3],
  name: 'Room B',
};

/** A message from user 1 in room A that this device (user 2) decrypts to 'secret A'. */
const legit: MessageView = {
  authTag: 'dGFn',
  chainIndex: 0,
  ciphertext: 'Y2lwaGVy',
  createdAt: '2026-01-01T00:00:00.000Z',
  id: '0190a000-0000-7000-8000-000000000001',
  idempotencyKey: 'f0000000-0000-4000-8000-000000000001',
  iv: 'aXY=',
  keyEpoch: 1,
  roomId: roomA.id,
  senderId: 1,
  signature: 'c2ln',
};

/** The F-22 reattribution: the server replays that id in room B under user 3 with garbage ciphertext. */
const forged: MessageView = {
  ...legit,
  ciphertext: 'Z2FyYmFnZQ==',
  roomId: roomB.id,
  senderId: 3,
};

/** A message this device (user 2) sent in room A; it decrypts to 'hello own'. */
const own: MessageView = {
  ...legit,
  id: '0190a000-0000-7000-8000-000000000002',
  idempotencyKey: 'f0000000-0000-4000-8000-000000000002',
  senderId: 2,
};

type Harness = {
  readonly fixture: ComponentFixture<ChatPage>;
  readonly socket: { readonly latestMessage: ReturnType<typeof signal<MessageView | null>> };
};

async function createHarness(rows: Readonly<Record<string, MessageView[]>>): Promise<Harness> {
  const history = new Map<string, MessageView[]>(Object.entries(rows));
  const latestMessage = signal<MessageView | null>(null);
  const socket: Partial<MessagingSocketService> = {
    connect: noop,
    connectionState: signal('disconnected'),
    disconnect: noop,
    emitReceipt: noop,
    emitTyping: noop,
    lastError: signal(null),
    latestAck: signal(null),
    latestMessage,
    onlineByRoom: signal({}),
    receiptsByRoom: signal({}),
    roomRotated: signal(null),
    senderKeysAvailable: signal(null),
    subscribeRoom: noop,
    typingByRoom: signal({}),
  };
  const api: Partial<MessagingApiService> = {
    listMembers: async () => [],
    listMessages: async (roomId: string) => ({ messages: history.get(roomId) ?? [], nextBefore: null }),
    listReceipts: async () => [],
    listRooms: async () => [roomA, roomB],
  };
  const auth: Partial<AuthService> = {
    currentUser: signal({ id: 2, name: 'zen' }),
    refresh: async () => ({ id: 2, name: 'zen' }),
  };
  const outbox: Partial<ChatOutboxService> = {
    entries: signal([]),
    init: resolvedVoid,
  };

  TestBed.resetTestingModule();
  await TestBed.configureTestingModule({
    imports: [ChatPage],
    providers: [
      provideRouter([]),
      provideTanStackQuery(() => new QueryClient()),
      { provide: AuthService, useValue: auth },
      { provide: ChatCryptoService, useValue: stubCrypto() },
      { provide: ChatOutboxService, useValue: outbox },
      { provide: MessagingApiService, useValue: api },
      { provide: MessagingSocketService, useValue: socket },
    ],
  }).compileComponents();

  const fixture = TestBed.createComponent(ChatPage);
  fixture.detectChanges();
  await settle(fixture);
  return { fixture, socket: { latestMessage } };
}

function logText(fixture: ComponentFixture<ChatPage>): string {
  const host: HTMLElement = fixture.nativeElement;
  return host.querySelector('[role="log"]')?.textContent ?? '';
}

function noop(): void {
  // Stubbed side effect the page does not need here.
}

async function resolvedVoid(): Promise<void> {
  // Stubbed async side effect the page does not need here.
}

function sameMessage(a: MessageView, b: MessageView): boolean {
  return (
    a.id === b.id &&
    a.senderId === b.senderId &&
    a.roomId === b.roomId &&
    a.createdAt === b.createdAt &&
    a.idempotencyKey === b.idempotencyKey &&
    a.ciphertext === b.ciphertext
  );
}

function select(fixture: ComponentFixture<ChatPage>, roomName: string): void {
  const host: HTMLElement = fixture.nativeElement;
  const button = [...host.querySelectorAll<HTMLButtonElement>('#rooms-sidebar li button')].find((b) =>
    b.textContent.includes(roomName),
  );
  if (!button) {
    throw new Error(`room button ${roomName} not rendered`);
  }
  button.click();
}

async function settle(fixture: ComponentFixture<ChatPage>): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    // eslint-disable-next-line no-await-in-loop -- each round lets queries, effects and decrypts finish
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    fixture.detectChanges();
    // eslint-disable-next-line no-await-in-loop -- same as above
    await fixture.whenStable();
  }
}

/**
 * Stub crypto that follows the real service's contract (S9 F1): text only for the exact legit message, once it went
 * through decryptMessage; anything else does not decrypt.
 */
function stubCrypto(): Record<string, unknown> {
  let decrypted = false;
  let decryptedOwn = false;
  return {
    changedMembersByRoom: signal({}),
    decryptMessage: async (message: MessageView) => {
      if (sameMessage(message, legit)) {
        decrypted = true;
        return 'secret A';
      }
      if (sameMessage(message, own)) {
        decryptedOwn = true;
        return 'hello own';
      }
      return null;
    },
    ensureSession: resolvedVoid,
    getCachedPlaintext: (message: MessageView) => {
      if (decrypted && sameMessage(message, legit)) {
        return 'secret A';
      }
      return decryptedOwn && sameMessage(message, own) ? 'hello own' : null;
    },
    identityReady: signal(true),
    invalidateEnvelopes: noop,
    keyConflictsByRoom: signal({}),
    ownKeyMismatchRooms: signal({}),
    prepareRoomEpoch: resolvedVoid,
    searchLocalPlaintexts: () => [],
  };
}

describe('ChatPage displayed plaintext binding (S9 F1, F-22)', () => {
  beforeEach(() => {
    // jsdom has no layout: give the virtualized scroller a height so rows render.
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    // The page restores the room from `#room=`; start every case without one.
    window.history.replaceState(null, '', window.location.pathname);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the text of a legitimate message', async () => {
    const { fixture } = await createHarness({ [roomA.id]: [legit] });
    select(fixture, 'Room A');
    await settle(fixture);
    expect(logText(fixture)).toContain('secret A');
  });

  it('never shows room A plaintext for a live frame replaying its id in room B under another sender', async () => {
    const { fixture, socket } = await createHarness({ [roomA.id]: [legit] });
    select(fixture, 'Room A');
    await settle(fixture);
    expect(logText(fixture)).toContain('secret A');

    socket.latestMessage.set(forged);
    await settle(fixture);
    select(fixture, 'Room B');
    await settle(fixture);

    const log = logText(fixture);
    expect(log).not.toContain('secret A');
    expect(log).toContain('#3');
  });

  it('never shows room A plaintext for a history row replaying its id in room B under another sender', async () => {
    const { fixture } = await createHarness({ [roomA.id]: [legit], [roomB.id]: [forged] });
    select(fixture, 'Room A');
    await settle(fixture);
    expect(logText(fixture)).toContain('secret A');

    select(fixture, 'Room B');
    await settle(fixture);

    const log = logText(fixture);
    expect(log).not.toContain('secret A');
    expect(log).toContain('#3');
  });
});

describe('ChatPage message states and room actions (S10)', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    window.history.replaceState(null, '', window.location.pathname);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('draws an own message status from data-status and keeps its label as text', async () => {
    const { fixture } = await createHarness({ [roomA.id]: [legit, own] });
    select(fixture, 'Room A');
    await settle(fixture);
    const host: HTMLElement = fixture.nativeElement;

    const ownBubble = host.querySelector<HTMLElement>('.message[data-own="true"]');
    expect(ownBubble?.textContent).toContain('hello own');
    expect(ownBubble?.getAttribute('data-status')).toBe('sent');
    expect(ownBubble?.querySelector('.message-status')?.textContent.trim()).toBe('Enviado');

    const otherBubble = host.querySelector<HTMLElement>('.message[data-own="false"]');
    expect(otherBubble?.textContent).toContain('secret A');
    expect(otherBubble?.querySelector('.message-status')).toBeNull();
  });

  it('marks a message without a local key as undecryptable with visible text', async () => {
    const { fixture } = await createHarness({ [roomB.id]: [forged] });
    select(fixture, 'Room B');
    await settle(fixture);
    const host: HTMLElement = fixture.nativeElement;

    const bubble = host.querySelector<HTMLElement>('.message[data-undecryptable="true"]');
    expect(bubble?.querySelector('.message-text')?.textContent).toContain('Mensaje cifrado');
  });

  it('ties the Manage room trigger to its popover and reports whether it is open', async () => {
    const { fixture } = await createHarness({ [roomA.id]: [legit] });
    select(fixture, 'Room A');
    await settle(fixture);
    const host: HTMLElement = fixture.nativeElement;

    const trigger = host.querySelector<HTMLButtonElement>('button[popovertarget="room-actions-panel"]');
    const panel = host.querySelector<HTMLElement>('#room-actions-panel');
    expect(trigger?.getAttribute('aria-controls')).toBe('room-actions-panel');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(panel?.getAttribute('popover')).toBe('auto');

    panel?.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' }));
    fixture.detectChanges();
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');

    panel?.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'closed' }));
    fixture.detectChanges();
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
  });
});
