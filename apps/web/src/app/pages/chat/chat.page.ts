import type { MessageView, RoomSummary } from '@chat-rsa/contracts/messaging';

import { CdkDrag, type CdkDragDrop, CdkDropList, moveItemInArray } from '@angular/cdk/drag-drop';
import {
  afterEveryRender,
  Component,
  computed,
  effect,
  type ElementRef,
  inject,
  LOCALE_ID,
  type OnDestroy,
  type OnInit,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { form, FormField, maxLength, required, submit } from '@angular/forms/signals';
import { Router, RouterLink } from '@angular/router';
import { injectDebouncer } from '@tanstack/angular-pacer';
import { injectMutation, injectQuery, QueryClient } from '@tanstack/angular-query';
import { injectVirtualizer } from '@tanstack/angular-virtual';

import { AuthService } from '../../auth/auth.service';
import {
  ChatCryptoService,
  IdentityKeyChangedError,
  OwnIdentityKeyMismatchError,
  RoomKeysNotReadyError,
} from '../../messaging/chat-crypto.service';
import { ChatOutboxService, type OutboxEntry } from '../../messaging/chat-outbox.service';
import { MessagingApiService } from '../../messaging/messaging-api.service';
import { isRoomId } from '../../messaging/messaging-socket.schemas';
import { MessagingSocketService } from '../../messaging/messaging-socket.service';

/** Share of a message that must be on screen before it counts as read (legacy chat.page.ts). */
const READ_VISIBILITY_THRESHOLD = 0.6;

@Component({
  imports: [CdkDrag, CdkDropList, FormField, RouterLink],
  selector: 'app-chat-page',
  template: `
    <div class="chat" [attr.data-show-rooms]="showRoomsMobile() ? '' : null">
      <a class="skip-link" href="#composer-text" i18n="@@chat.skipToComposer">
        Saltar al cuadro de mensaje
      </a>

      <!-- Site header: brand, connection banner, account actions (legacy chat.es.html). -->
      <header class="site-header chat-header">
        <a class="brand" routerLink="/">
          <img alt="" class="brand-mark" height="32" src="assets/isotipo-96.webp" width="32" />
          <span class="brand-name">Komwasai</span>
        </a>
        <h1 class="visually-hidden" i18n="@@chat.heading">Chat</h1>

        @if (connectionBanner(); as bannerText) {
          <p class="banner" role="status" [attr.data-state]="socket.connectionState()">
            {{ bannerText }}
          </p>
        }

        <div class="header-nav">
          <a
            class="link-quiet"
            [attr.href]="switchLocaleHref()"
            [attr.hreflang]="otherLocale()"
            [attr.lang]="otherLocale()"
          >
            {{ otherLocaleLabel() }}
          </a>
          @if (socket.connectionState() === 'unauthorized') {
            <a class="button-pill" i18n="@@nav.signIn" routerLink="/sign-in"> Entrar </a>
          }
          <button
            class="sign-out"
            type="button"
            [attr.aria-busy]="signingOut() ? 'true' : null"
            [disabled]="signingOut()"
            (click)="onSignOut()"
          >
            <span i18n="@@auth.signOut">Cerrar sesión</span>
          </button>
        </div>
      </header>

      <!-- Narrow screens show the rooms list or the open room, never both (data-show-rooms). -->
      <aside
        aria-label="Salas"
        class="sidebar"
        id="rooms-sidebar"
        i18n-aria-label="@@chat.roomsAria"
      >
        <div class="sidebar-head">
          <h2 #roomsTitle id="rooms-title" i18n="@@chat.roomsHeading" tabindex="-1">Salas</h2>
          @if (activeRoom()) {
            <button
              class="rooms-switch rooms-back"
              type="button"
              (click)="toggleRoomsMobile(false)"
            >
              <span i18n="@@chat.backToRoom">Volver a la sala</span>
            </button>
          }
        </div>

        <ul
          aria-label="Lista de salas"
          cdkDropList
          class="rooms"
          i18n-aria-label="@@chat.roomListAria"
          (cdkDropListDropped)="onRoomDrop($event)"
        >
          @for (room of orderedRooms(); track room.id) {
            <li cdkDrag>
              <button
                type="button"
                [attr.aria-current]="selectedRoomId() === room.id ? 'true' : null"
                (click)="selectRoom(room.id)"
              >
                <span>{{ room.name }}</span>
                <span class="room-count">
                  {{ room.memberIds.length }}
                  <span class="visually-hidden" i18n="@@chat.membersCountSr">miembros</span>
                </span>
              </button>
            </li>
          } @empty {
            <li class="hint rooms-empty" i18n="@@chat.noRooms">
              Aún no tienes salas. Crea una abajo.
            </li>
          }
        </ul>

        <details class="panel">
          <summary i18n="@@chat.newRoomTitle">Nueva sala</summary>
          <form class="stack" novalidate (submit)="onCreateRoom($event)">
            <div class="field">
              <label for="room-name" i18n="@@chat.newRoomNameLabel">Nombre de la sala</label>
              <input
                autocomplete="off"
                id="room-name"
                type="text"
                [attr.aria-invalid]="createRoomError() ? 'true' : null"
                [formField]="createRoomForm.name"
              />
            </div>
            <div class="field">
              <label for="room-members" i18n="@@chat.newRoomMembersLabel">Miembros</label>
              <input
                aria-describedby="room-members-hint"
                autocapitalize="none"
                autocomplete="off"
                autocorrect="off"
                id="room-members"
                spellcheck="false"
                type="text"
                [attr.aria-invalid]="createRoomError() ? 'true' : null"
                [formField]="createRoomForm.memberNames"
              />
              <p class="hint" id="room-members-hint" i18n="@@chat.newRoomMembersHint">
                Nombres de usuario, separados por comas o espacios.
              </p>
            </div>
            @if (createRoomError()) {
              <p class="form-message" role="alert">{{ createRoomError() }}</p>
            }
            <button
              class="button-pill"
              type="submit"
              [attr.aria-busy]="createRoomMutation.isPending() ? 'true' : null"
              [disabled]="createRoomMutation.isPending()"
            >
              <span i18n="@@chat.createRoomButton">Crear sala</span>
            </button>
          </form>
        </details>

        <!-- Local search over decrypted messages on this device -->
        <search class="panel">
          <div class="field">
            <label for="search-query" i18n="@@chat.searchLabel">Buscar mensajes</label>
            <input
              aria-describedby="search-hint"
              autocomplete="off"
              id="search-query"
              type="search"
              [value]="searchInput()"
              (input)="onSearchInput($event)"
            />
            <p class="hint" id="search-hint" i18n="@@chat.searchHint">
              Solo busca en los mensajes descifrados en este dispositivo.
            </p>
          </div>
          @if (debouncedSearch()) {
            @if (searchMatches().length > 0) {
              <ol
                aria-label="Resultados de búsqueda"
                class="search-results"
                i18n-aria-label="@@chat.searchResultsAria"
              >
                @for (match of searchMatches(); track match.id) {
                  <li>
                    <button type="button" (click)="selectRoom(match.roomId)">
                      <span class="search-result-meta">
                        {{ match.roomName }}
                        @if (match.senderName) {
                          · {{ match.senderName }}
                        }
                        @if (match.formattedTime) {
                          · {{ match.formattedTime }}
                        }
                      </span>
                      <span class="search-result-text">{{ match.text }}</span>
                    </button>
                  </li>
                }
              </ol>
            } @else {
              <p class="hint search-empty" i18n="@@chat.searchEmpty">
                No hay mensajes que coincidan en este dispositivo.
              </p>
            }
          }
        </search>
      </aside>

      @if (activeRoom(); as room) {
        <main
          aria-label="Mensajes de la sala"
          class="room"
          id="main"
          i18n-aria-label="@@chat.messagesAria"
          tabindex="-1"
        >
          <header class="room-header">
            <button
              aria-controls="rooms-sidebar"
              class="rooms-switch rooms-open"
              type="button"
              [attr.aria-expanded]="showRoomsMobile()"
              (click)="toggleRoomsMobile(true)"
            >
              <span i18n="@@chat.roomsHeading">Salas</span>
            </button>

            <div class="room-title">
              <h2 #roomNameHeading data-room-name tabindex="-1">{{ room.name }}</h2>
              <p class="tag">
                @if (crypto.identityReady()) {
                  <span i18n="@@chat.e2eeTag">Cifrado de extremo a extremo</span>
                } @else {
                  <span i18n="@@chat.e2eeInitializing">Inicializando claves E2EE…</span>
                }
              </p>
            </div>

            <ul aria-label="Miembros" class="members" i18n-aria-label="@@chat.membersAria">
              @for (member of roomMembers(); track member.id) {
                <li [attr.data-online]="isMemberOnline(room.id, member.id) ? 'true' : 'false'">
                  <span>{{ member.name }}</span>
                  @if (isMemberOnline(room.id, member.id)) {
                    <span class="visually-hidden" i18n="@@chat.memberOnlineSr">(en línea)</span>
                  } @else {
                    <span class="visually-hidden" i18n="@@chat.memberOfflineSr"
                      >(desconectado)</span
                    >
                  }
                </li>
              }
            </ul>

            <!-- TOFU identity-key change warning banner (S5) -->
            @if (changedMembersForActiveRoom().length > 0) {
              <div class="key-warnings" data-key-warnings role="alert">
                <p>{{ keyChangeWarningText() }}</p>
                <button data-trust-keys type="button" (click)="onTrustChangedKeys(room)">
                  <span i18n="@@chat.trustNewKey">Confiar en la nueva clave</span>
                </button>
              </div>
            }

            <!-- Own-key mismatch (F-10) or chain-key conflict (F-01) notices -->
            @if (securityNoticeText(); as secNotice) {
              <div class="key-warnings" data-security-notices role="alert">
                <p>{{ secNotice }}</p>
              </div>
            }

            <div class="room-actions">
              <button
                aria-controls="room-actions-panel"
                class="room-actions-trigger"
                popovertarget="room-actions-panel"
                type="button"
                [attr.aria-expanded]="roomActionsOpen()"
              >
                <span i18n="@@chat.manageRoom">Administrar sala</span>
              </button>
              <div
                #roomActionsPanel
                class="room-actions-panel"
                id="room-actions-panel"
                popover="auto"
                (toggle)="onRoomActionsToggle($event)"
              >
                <form class="stack" novalidate (submit)="onAddMember($event)">
                  <div class="field">
                    <label for="add-member-name" i18n="@@chat.addMemberLabel"
                      >Agregar miembro</label
                    >
                    <input
                      autocapitalize="none"
                      autocomplete="off"
                      autocorrect="off"
                      id="add-member-name"
                      spellcheck="false"
                      type="text"
                      [attr.aria-invalid]="addMemberError() ? 'true' : null"
                      [formField]="addMemberForm.name"
                    />
                  </div>
                  @if (addMemberError()) {
                    <p class="form-message" role="alert">{{ addMemberError() }}</p>
                  }
                  <button
                    class="button-pill"
                    type="submit"
                    [attr.aria-busy]="addMemberMutation.isPending() ? 'true' : null"
                    [disabled]="addMemberMutation.isPending()"
                  >
                    <span i18n="@@chat.addMemberButton">Agregar</span>
                  </button>
                </form>

                @if (leaveRoomError()) {
                  <p class="form-message" role="alert">{{ leaveRoomError() }}</p>
                }
                <button
                  class="danger"
                  type="button"
                  [disabled]="leaveRoomMutation.isPending()"
                  (click)="onLeaveRoom(room.id)"
                >
                  <span i18n="@@chat.leaveRoom">Salir de la sala</span>
                </button>
              </div>
            </div>
          </header>

          <!-- Messages: one centred reading column (TanStack Virtual rows + optimistic outbox). -->
          <div #scrollContainer class="messages-scroller">
            @if (hasOlderMessages()) {
              <button
                class="load-older"
                data-load-older
                type="button"
                [attr.aria-busy]="loadingOlder() ? 'true' : null"
                [disabled]="loadingOlder()"
                (click)="loadOlderMessages()"
              >
                @if (loadingOlder()) {
                  <span i18n="@@chat.loadingOlder">Cargando…</span>
                } @else {
                  <span i18n="@@chat.loadOlder">Cargar mensajes anteriores</span>
                }
              </button>
            }

            @if (messages().length === 0 && activeRoomOutbox().length === 0) {
              <p class="messages-empty" i18n="@@chat.emptyRoom">Aún no hay mensajes. Saluda.</p>
            } @else {
              @if (messages().length > 0) {
                <div
                  aria-label="Mensajes"
                  class="messages"
                  i18n-aria-label="@@chat.messagesListAria"
                  role="log"
                  [style.height.px]="virtualizer.getTotalSize()"
                >
                  @for (row of virtualizer.getVirtualItems(); track row.key) {
                    @if (messages()[row.index]; as msg) {
                      <div
                        class="message-row"
                        [style.transform]="'translateY(' + row.start + 'px)'"
                      >
                        @if (decryptedByBinding()[bindingOf(msg)]; as text) {
                          <article
                            class="message"
                            [attr.data-own]="isOwnMessage(msg) ? 'true' : 'false'"
                            [attr.data-read-id]="isOwnMessage(msg) ? null : msg.id"
                            [attr.data-status]="
                              isOwnMessage(msg) ? messageReceiptStatus(msg) : null
                            "
                          >
                            <p class="message-meta">
                              <span class="message-sender">{{ senderName(msg.senderId) }}</span>
                              <time class="message-time" [attr.datetime]="msg.createdAt">
                                {{ formatTime(msg.createdAt) }}
                              </time>
                            </p>
                            <p class="message-text">{{ text }}</p>
                            @if (isOwnMessage(msg)) {
                              <p class="message-status">
                                <span class="message-status-label">
                                  {{ receiptStatusLabel(messageReceiptStatus(msg)) }}
                                </span>
                              </p>
                            }
                          </article>
                        } @else if (undecryptableByBinding()[bindingOf(msg)]) {
                          <article
                            class="message"
                            data-undecryptable="true"
                            [attr.data-own]="isOwnMessage(msg) ? 'true' : 'false'"
                          >
                            <p class="message-meta">
                              <span class="message-sender">{{ senderName(msg.senderId) }}</span>
                              <time class="message-time" [attr.datetime]="msg.createdAt">
                                {{ formatTime(msg.createdAt) }}
                              </time>
                            </p>
                            <p class="message-text" i18n="@@chat.encryptedFallback">
                              Mensaje cifrado (sin clave local)
                            </p>
                          </article>
                        } @else {
                          <article
                            class="message"
                            data-decrypting="true"
                            [attr.data-own]="isOwnMessage(msg) ? 'true' : 'false'"
                          >
                            <p class="message-meta">
                              <span class="message-sender">{{ senderName(msg.senderId) }}</span>
                              <time class="message-time" [attr.datetime]="msg.createdAt">
                                {{ formatTime(msg.createdAt) }}
                              </time>
                            </p>
                            <p class="message-text" i18n="@@chat.decrypting">Descifrando…</p>
                          </article>
                        }
                      </div>
                    }
                  }
                </div>
              }

              <!-- Optimistic pending & failed outbox messages (S9) -->
              @for (pending of activeRoomOutbox(); track pending.idempotencyKey) {
                <article
                  class="message"
                  data-own="true"
                  [attr.data-failed]="pending.status === 'failed' ? 'true' : null"
                  [attr.data-status]="pending.status === 'pending' ? 'pending' : null"
                >
                  <p class="message-meta">
                    <span class="message-sender">{{ auth.currentUser()?.name }}</span>
                    <time class="message-time" [attr.datetime]="pending.createdAt">
                      {{ formatTime(pending.createdAt) }}
                    </time>
                  </p>
                  <p class="message-text">{{ pending.text }}</p>
                  <p class="message-status">
                    @if (pending.status === 'failed') {
                      <span class="message-status-label">
                        {{
                          pending.error || (isSpanish() ? 'No se pudo enviar' : 'Failed to send')
                        }}
                      </span>
                      <button
                        class="message-retry"
                        type="button"
                        (click)="retryOutboxEntry(room, pending)"
                      >
                        <span i18n="@@chat.retry">Reintentar</span>
                      </button>
                    } @else {
                      <span class="message-status-label" i18n="@@chat.sending">Enviando…</span>
                    }
                  </p>
                </article>
              }
            }
          </div>

          @if (typingText(); as typing) {
            <p class="typing" role="status">{{ typing }}</p>
          }

          <form
            aria-label="Enviar un mensaje"
            class="composer"
            i18n-aria-label="@@chat.composerAria"
            novalidate
            (submit)="onComposeSubmit($event)"
          >
            <label class="visually-hidden" for="composer-text" i18n="@@chat.composeLabel">
              Mensaje
            </label>
            <textarea
              autocomplete="off"
              id="composer-text"
              i18n-placeholder="@@chat.composePlaceholder"
              placeholder="Escribe un mensaje. Enter envía, Mayús+Enter agrega una línea."
              rows="2"
              [formField]="composeForm.text"
              (input)="onComposerInput()"
              (keydown)="onComposerKeydown($event)"
            ></textarea>
            <button
              class="button-primary composer-send"
              type="submit"
              [attr.aria-busy]="sending() ? 'true' : null"
              [disabled]="sending()"
            >
              <span i18n="@@chat.sendButton">Enviar</span>
            </button>
          </form>
        </main>
      } @else {
        <section class="room-placeholder" id="main" tabindex="-1">
          <p i18n="@@chat.pickRoomHint">Elige una sala, o crea una, para empezar a chatear.</p>
        </section>
      }

      @if (notice()) {
        <p class="notice" role="status">{{ notice() }}</p>
      }
    </div>
  `,
})
export class ChatPage implements OnDestroy, OnInit {
  protected readonly roomOrder = signal<readonly string[]>([]);
  protected readonly auth = inject(AuthService);
  protected readonly roomsQuery = injectQuery(() => ({
    enabled: this.auth.currentUser() !== null,
    queryFn: async () => this.api.listRooms(),
    queryKey: ['rooms'] as const,
  }));
  protected readonly orderedRooms = computed(() => {
    const rooms = this.roomsQuery.data() ?? [];
    const order = this.roomOrder();
    if (order.length === 0) {
      return rooms;
    }
    const indexMap = new Map(order.map((id, idx) => [id, idx]));
    return [...rooms].toSorted(
      (a, b) =>
        (indexMap.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (indexMap.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    );
  });

  protected readonly selectedRoomId = signal<null | string>(null);
  protected readonly activeRoom = computed(() => {
    const id = this.selectedRoomId();
    return this.orderedRooms().find((r) => r.id === id) ?? null;
  });
  protected readonly outbox = inject(ChatOutboxService);
  protected readonly activeRoomOutbox = computed(() => {
    const roomId = this.selectedRoomId();
    if (!roomId) {
      return [];
    }
    return this.outbox.entries().filter((entry) => entry.roomId === roomId);
  });

  protected readonly addMemberError = signal('');
  protected readonly addMemberModel = signal({ name: '' });
  protected readonly addMemberForm = form(this.addMemberModel, (path) => {
    required(path.name);
  });
  protected readonly addMemberMutation = injectMutation(() => ({
    mutationFn: async (input: { name: string; roomId: string }) => {
      const target = await this.api.lookupUser(input.name.trim());
      return this.api.addMember(input.roomId, target.id);
    },
    onSuccess: async (room: RoomSummary) => {
      await Promise.all([
        this.queryClient.invalidateQueries({ queryKey: ['rooms'] }),
        this.queryClient.invalidateQueries({ queryKey: ['members', room.id] }),
      ]);
      this.addMemberModel.set({ name: '' });
    },
  }));
  protected readonly crypto = inject(ChatCryptoService);

  protected readonly changedMembersForActiveRoom = computed(() => {
    const roomId = this.selectedRoomId();
    return roomId ? (this.crypto.changedMembersByRoom()[roomId] ?? []) : [];
  });

  protected readonly composeModel = signal({ text: '' });
  protected readonly composeForm = form(this.composeModel, (path) => {
    required(path.text);
    maxLength(path.text, 4000);
  });
  private readonly locale = inject(LOCALE_ID);
  protected readonly isSpanish = computed(() => this.locale.toLowerCase().startsWith('es'));

  protected readonly socket = inject(MessagingSocketService);

  protected readonly connectionBanner = computed(() => {
    const state = this.socket.connectionState();
    if (state === 'connected') {
      return '';
    }
    if (state === 'unauthorized') {
      return this.isSpanish()
        ? 'Tu sesión expiró. Vuelve a entrar.'
        : 'Your session expired. Please sign in again.';
    }
    if (state === 'connecting') {
      return this.isSpanish() ? 'Conectando…' : 'Connecting…';
    }
    return this.isSpanish() ? 'Sin conexión. Reintentando…' : 'Disconnected. Reconnecting…';
  });
  protected readonly createRoomError = signal('');

  protected readonly createRoomModel = signal({ memberNames: '', name: '' });
  protected readonly createRoomForm = form(this.createRoomModel, (path) => {
    required(path.name);
    required(path.memberNames);
  });
  protected readonly createRoomMutation = injectMutation(() => ({
    mutationFn: async (input: { memberNames: string; name: string }) => {
      const names = input.memberNames
        .split(/[\s,]+/u)
        .map((n) => n.trim())
        .filter((n) => n.length > 0);
      const users = await Promise.all(names.map(async (n) => this.api.lookupUser(n)));
      return this.api.createRoom(
        input.name.trim(),
        users.map((u) => u.id),
      );
    },
    onSuccess: async (room: RoomSummary) => {
      await this.queryClient.invalidateQueries({ queryKey: ['rooms'] });
      this.selectRoom(room.id);
      this.createRoomModel.set({ memberNames: '', name: '' });
    },
  }));
  protected readonly debouncedSearch = signal('');

  /**
   * Displayed plaintext keyed by the whole message binding (`messageBinding`), never by id alone,
   * so a frame that reuses an id under another sender, room, time or idempotency key shows no text
   * until it decrypts on its own (S9 F1, F-22).
   */
  protected readonly decryptedByBinding = signal<Readonly<Record<string, string>>>({});
  protected readonly messagesQuery = injectQuery(() => {
    const roomId = this.selectedRoomId();
    return {
      enabled: roomId !== null && this.auth.currentUser() !== null,
      queryFn: async () => this.api.listMessages(roomId ?? ''),
      queryKey: ['messages', roomId] as const,
    };
  });
  protected readonly olderPageState = signal<{ loaded: boolean; nextBefore: null | string }>({
    loaded: false,
    nextBefore: null,
  });
  protected readonly hasOlderMessages = computed(() => {
    const state = this.olderPageState();
    if (state.loaded) {
      return state.nextBefore !== null;
    }
    return (this.messagesQuery.data()?.nextBefore ?? null) !== null;
  });
  protected readonly keyChangeWarningText = computed(() => {
    const changed = this.changedMembersForActiveRoom();
    if (changed.length === 0) {
      return '';
    }
    const names = changed.map((id) => this.senderName(id)).join(', ');
    return this.isSpanish()
      ? `La clave de identidad de ${names} cambió. Los envíos están pausados hasta que confíes en la nueva clave.`
      : `The identity key for ${names} changed. Sending is paused until you trust the new key.`;
  });

  protected readonly leaveRoomError = signal('');
  protected readonly leaveRoomMutation = injectMutation(() => ({
    mutationFn: async (roomId: string) => this.api.leaveRoom(roomId),
    onSuccess: async (_room: RoomSummary, roomId: string) => {
      await this.crypto.deleteRoomKeys(roomId).catch(() => null);
      await this.outbox.removeForRoom(roomId);
      this.forgetRoom(roomId);
      this.selectedRoomId.set(null);
      this.showRoomsMobile.set(true);
      await this.queryClient.invalidateQueries({ queryKey: ['rooms'] });
    },
  }));
  protected readonly liveMessages = signal<readonly MessageView[]>([]);
  protected readonly loadingOlder = signal(false);

  protected readonly membersQuery = injectQuery(() => {
    const roomId = this.selectedRoomId();
    return {
      enabled: roomId !== null && this.auth.currentUser() !== null,
      queryFn: async () => this.api.listMembers(roomId ?? ''),
      queryKey: ['members', roomId] as const,
    };
  });

  protected readonly roomMembers = computed(() => this.membersQuery.data() ?? []);

  protected readonly memberNameById = computed(() => {
    const map = new Map<number, string>();
    const current = this.auth.currentUser();
    if (current) {
      map.set(current.id, current.name);
    }
    for (const member of this.roomMembers()) {
      map.set(member.id, member.name);
    }
    return map;
  });

  protected readonly receiptsQuery = injectQuery(() => {
    const roomId = this.selectedRoomId();
    return {
      enabled: roomId !== null && this.auth.currentUser() !== null,
      queryFn: async () => this.api.listReceipts(roomId ?? ''),
      queryKey: ['receipts', roomId] as const,
    };
  });

  protected readonly mergedReceipts = computed(() => {
    const roomId = this.selectedRoomId();
    const map: Record<number, { delivered: null | string; read: null | string }> = {};
    for (const row of this.receiptsQuery.data() ?? []) {
      map[row.userId] = { delivered: row.delivered, read: row.read };
    }
    if (roomId) {
      const live = this.socket.receiptsByRoom()[roomId];
      if (live) {
        for (const [idStr, rec] of Object.entries(live)) {
          map[Number(idStr)] = { delivered: rec.delivered, read: rec.read };
        }
      }
    }
    return map;
  });

  protected readonly olderMessages = signal<readonly MessageView[]>([]);

  protected readonly messages = computed(() => {
    const roomId = this.selectedRoomId();
    const older = this.olderMessages().filter((m) => m.roomId === roomId);
    const history = this.messagesQuery.data()?.messages ?? [];
    const live = this.liveMessages().filter((m) => m.roomId === roomId);
    // Deduplicated by the whole binding, not the bare id: an earlier forged row reusing an id never
    // hides the legitimate message (T7b advisory).
    const seen = new Set<string>();
    const combined: MessageView[] = [];
    for (const item of [...older, ...history.toReversed(), ...live]) {
      const binding = messageBinding(item);
      if (!seen.has(binding)) {
        seen.add(binding);
        combined.push(item);
      }
    }
    return combined;
  });

  protected readonly notice = signal('');

  protected readonly otherLocale = computed(() => (this.isSpanish() ? 'en' : 'es'));

  protected readonly otherLocaleLabel = computed(() => (this.isSpanish() ? 'English' : 'Español'));

  /**
   * Mirrors the Manage room popover; reset whenever the open room changes or its popover host goes
   * away.
   */
  protected readonly roomActionsOpen = signal(false);
  protected readonly roomNameHeading = viewChild<ElementRef<HTMLHeadingElement>>('roomNameHeading');

  protected readonly roomsTitle = viewChild<ElementRef<HTMLHeadingElement>>('roomsTitle');
  protected readonly scrollContainer = viewChild<ElementRef<HTMLDivElement>>('scrollContainer');
  protected readonly searchInput = signal('');
  protected readonly searchMatches = computed(() => {
    const term = this.debouncedSearch();
    if (!term) {
      return [];
    }
    // Subscribe to decryptedByBinding so results refresh as messages decrypt.
    this.decryptedByBinding();
    const roomNameById = new Map(this.orderedRooms().map((r) => [r.id, r.name]));
    const localHits = this.crypto.searchLocalPlaintexts(term);
    return localHits.map((record) => ({
      formattedTime: record.createdAt ? this.formatTime(record.createdAt) : '',
      id: record.id,
      roomId: record.roomId,
      roomName: roomNameById.get(record.roomId) ?? '',
      senderName: record.senderId === undefined ? '' : this.senderName(record.senderId),
      text: record.text,
    }));
  });
  protected readonly securityNoticeText = computed(() => {
    const roomId = this.selectedRoomId();
    if (!roomId) {
      return '';
    }
    if (this.crypto.ownKeyMismatchRooms()[roomId]) {
      return this.isSpanish()
        ? 'Tu clave de identidad en el servidor no coincide con la de este dispositivo.'
        : 'Your identity key on the server does not match this device.';
    }
    const conflicts = this.crypto.keyConflictsByRoom()[roomId] ?? [];
    if (conflicts.length > 0) {
      const names = conflicts.map((id) => this.senderName(id)).join(', ');
      return this.isSpanish()
        ? `Conflicto de clave detectado para ${names}.`
        : `Sender key conflict detected for ${names}.`;
    }
    return '';
  });
  protected readonly sending = signal(false);
  protected readonly showRoomsMobile = signal(false);
  protected readonly signingOut = signal(false);

  protected readonly switchLocaleHref = computed(() => `/chat?lang=${this.otherLocale()}`);
  protected readonly typingText = computed(() => {
    const roomId = this.selectedRoomId();
    const selfId = this.auth.currentUser()?.id;
    if (!roomId || selfId === undefined) {
      return '';
    }
    const typers = (this.socket.typingByRoom()[roomId] ?? []).filter((id) => id !== selfId);
    if (typers.length === 0) {
      return '';
    }
    const names = typers.map((id) => this.senderName(id)).join(', ');
    return this.isSpanish() ? `${names} está escribiendo…` : `${names} is typing…`;
  });
  /** Messages that failed to decrypt, keyed like `decryptedByBinding`. */
  protected readonly undecryptableByBinding = signal<Readonly<Record<string, true>>>({});
  protected readonly virtualizer = injectVirtualizer(() => ({
    count: this.messages().length,
    estimateSize: () => 92,
    overscan: 8,
    scrollElement: this.scrollContainer(),
  }));
  /** The open room's id only, so a rooms refetch of the same room does not count as a room change. */
  private readonly activeRoomId = computed(() => this.activeRoom()?.id ?? null);
  private readonly api = inject(MessagingApiService);
  private readonly decryptRetryTick = signal(0);
  private hashRestored = false;
  /** Newest `delivered` and `read` receipt sent per room; watermarks only move forward. */
  private readonly lastDeliveredByRoom = new Map<string, string>();
  private readonly lastReadByRoom = new Map<string, string>();
  private readonly observedRows = new Set<Element>();
  private readonly queryClient = inject(QueryClient);
  private readObserver: IntersectionObserver | null = null;
  private readonly roomActionsPanel = viewChild<ElementRef<HTMLElement>>('roomActionsPanel');

  private readonly router = inject(Router);
  private readonly searchDebouncer = injectDebouncer(
    (value: string) => {
      this.debouncedSearch.set(value.trim().toLowerCase());
    },
    { wait: 200 },
  );
  private readonly typingStopDebouncer = injectDebouncer(
    (roomId: string) => {
      this.socket.emitTyping({ active: false, roomId });
    },
    { wait: 1800 },
  );
  /** Decrypted other-member rows an IntersectionObserver reports on screen (S9 F3). */
  private readonly visibleRows = new Set<Element>();
  constructor() {
    effect(() => {
      const incoming = this.socket.latestMessage();
      if (incoming) {
        void this.handleIncomingMessage(incoming);
      }
    });

    effect(() => {
      const ack = this.socket.latestAck();
      if (ack) {
        void this.outbox.markSent(ack.idempotencyKey);
      }
    });

    effect(() => {
      const err = this.socket.lastError();
      if (err) {
        void this.handleSocketError(err);
      }
    });

    effect(() => {
      if (this.socket.connectionState() === 'connected') {
        void this.flushAllPendingOutbox();
        this.flushReads();
      }
    });

    afterEveryRender(() => {
      this.syncReadObserver();
    });

    effect(() => {
      const ev = this.socket.senderKeysAvailable();
      if (ev) {
        this.crypto.invalidateEnvelopes(ev.roomId, ev.keyEpoch);
        this.undecryptableByBinding.set({});
        this.decryptRetryTick.update((n) => n + 1);
      }
    });

    effect(() => {
      const ev = this.socket.roomRotated();
      if (ev) {
        void this.handleRoomRotated(ev.roomId, ev.keyEpoch);
      }
    });

    effect(() => {
      this.decryptRetryTick();
      const user = this.auth.currentUser();
      const list = this.messages();
      if (!user || list.length === 0) {
        return;
      }
      void this.decryptVisible(list, user.id);
      this.emitDeliveredIfNeeded(list, user.id);
      this.scrollToBottomIfNear();
    });

    effect(() => {
      // Switching or leaving the room (which destroys the popover without a reliable toggle event)
      // closes the Manage room popover, so its trigger never reports a panel that is not open.
      this.activeRoomId();
      untracked(() => {
        this.closeRoomActions();
      });
    });

    effect(() => {
      const rooms = this.orderedRooms();
      if (this.hashRestored || rooms.length === 0) {
        return;
      }
      this.hashRestored = true;
      const hashRoomId = readRoomIdFromHash();
      if (hashRoomId && rooms.some((r) => r.id === hashRoomId)) {
        this.selectRoom(hashRoomId);
      }
    });
  }

  ngOnDestroy(): void {
    window.removeEventListener('pageshow', this.onPageShow);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.readObserver?.disconnect();
    this.readObserver = null;
    this.observedRows.clear();
    this.visibleRows.clear();
    this.socket.disconnect();
  }

  ngOnInit(): void {
    window.addEventListener('pageshow', this.onPageShow);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    void this.bootstrap();
  }

  protected bindingOf(msg: MessageView): string {
    return messageBinding(msg);
  }

  protected formatTime(iso: string): string {
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) {
      return iso;
    }
    return parsed.toLocaleTimeString(this.isSpanish() ? 'es-MX' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  protected isMemberOnline(roomId: string, userId: number): boolean {
    if (userId === this.auth.currentUser()?.id) {
      return this.socket.connectionState() === 'connected';
    }
    return (this.socket.onlineByRoom()[roomId] ?? []).includes(userId);
  }

  protected isOwnMessage(msg: MessageView): boolean {
    return msg.senderId === this.auth.currentUser()?.id;
  }

  protected async loadOlderMessages(): Promise<void> {
    const roomId = this.selectedRoomId();
    const state = this.olderPageState();
    const cursor = state.loaded
      ? state.nextBefore
      : (this.messagesQuery.data()?.nextBefore ?? null);
    if (!roomId || !cursor || this.loadingOlder()) {
      return;
    }
    this.loadingOlder.set(true);
    const scroller = this.scrollContainer()?.nativeElement;
    const prevHeight = scroller?.scrollHeight ?? 0;
    try {
      const page = await this.api.listMessages(roomId, cursor);
      const batch = page.messages.toReversed();
      this.olderMessages.update((prev) => [...batch, ...prev]);
      this.olderPageState.set({ loaded: true, nextBefore: page.nextBefore });
      if (scroller) {
        requestAnimationFrame(() => {
          scroller.scrollTop += scroller.scrollHeight - prevHeight;
        });
      }
    } finally {
      this.loadingOlder.set(false);
    }
  }

  protected messageReceiptStatus(msg: MessageView): 'delivered' | 'read' | 'sent' {
    const selfId = this.auth.currentUser()?.id;
    const receipts = this.mergedReceipts();
    let delivered = false;
    for (const [idStr, rec] of Object.entries(receipts)) {
      if (Number(idStr) !== selfId) {
        if (rec.read && rec.read >= msg.id) {
          return 'read';
        }
        if (rec.delivered && rec.delivered >= msg.id) {
          delivered = true;
        }
      }
    }
    return delivered ? 'delivered' : 'sent';
  }

  protected onAddMember(event: Event): void {
    event.preventDefault();
    this.addMemberError.set('');
    const roomId = this.selectedRoomId();
    if (!roomId) {
      return;
    }
    void submit(this.addMemberForm, async () => {
      try {
        await this.addMemberMutation.mutateAsync({
          name: this.addMemberModel().name,
          roomId,
        });
      } catch {
        this.addMemberError.set(
          this.isSpanish()
            ? 'No se pudo agregar a ese usuario. Verifica el nombre.'
            : 'Could not add that user. Check the username.',
        );
      }
    });
  }

  protected onComposerInput(): void {
    const roomId = this.selectedRoomId();
    if (!roomId) {
      return;
    }
    this.socket.emitTyping({ active: true, roomId });
    this.typingStopDebouncer.maybeExecute(roomId);
  }

  protected onComposerKeydown(event: KeyboardEvent): void {
    if (event.isComposing) {
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.onComposeSubmit(event);
    }
  }

  protected onComposeSubmit(event: Event): void {
    event.preventDefault();
    this.notice.set('');
    const room = this.activeRoom();
    const user = this.auth.currentUser();
    if (!room || !user) {
      return;
    }
    void submit(this.composeForm, async () => {
      const text = this.composeModel().text.trim();
      if (!text) {
        return;
      }
      this.sending.set(true);
      try {
        const entry = await this.outbox.enqueue(room.id, text);
        this.composeModel.set({ text: '' });
        this.socket.emitTyping({ active: false, roomId: room.id });
        await this.flushOutboxEntry(room, user.id, entry);
      } finally {
        this.sending.set(false);
      }
    });
  }

  protected onCreateRoom(event: Event): void {
    event.preventDefault();
    this.createRoomError.set('');
    void submit(this.createRoomForm, async () => {
      try {
        await this.createRoomMutation.mutateAsync(this.createRoomModel());
      } catch {
        this.createRoomError.set(
          this.isSpanish()
            ? 'No se pudo crear la sala. Verifica los nombres de usuario.'
            : 'Could not create room. Check the usernames and try again.',
        );
      }
    });
  }

  protected onLeaveRoom(roomId: string): void {
    this.leaveRoomError.set('');
    void this.leaveRoomMutation.mutateAsync(roomId).catch((error: unknown) => {
      this.leaveRoomError.set(formatLeaveRoomError(error, this.isSpanish()));
    });
  }

  protected onRoomDrop(event: CdkDragDrop<RoomSummary[]>): void {
    const current = this.orderedRooms().map((r) => r.id);
    moveItemInArray(current, event.previousIndex, event.currentIndex);
    this.roomOrder.set(current);
  }

  protected onSearchInput(event: Event): void {
    const { target } = event;
    if (target instanceof HTMLInputElement) {
      this.searchInput.set(target.value);
      this.searchDebouncer.maybeExecute(target.value);
    }
  }

  protected async onSignOut(): Promise<void> {
    this.signingOut.set(true);
    try {
      this.socket.disconnect();
      this.crypto.reset();
      this.outbox.reset();
      await this.auth.signOut();
      await this.router.navigateByUrl('/sign-in', { replaceUrl: true });
    } finally {
      this.signingOut.set(false);
    }
  }

  protected async onTrustChangedKeys(room: RoomSummary): Promise<void> {
    const user = this.auth.currentUser();
    if (!user) {
      return;
    }
    this.notice.set('');
    await this.crypto.trustChangedKeys(room.id, user.id);
    await this.crypto.prepareRoomEpoch(room, user.id).catch(() => null);
    await this.flushAllPendingOutbox();
  }

  /**
   * Mirrors the native popover's state into `roomActionsOpen`, which the trigger exposes as
   * `aria-expanded`; styles.css turns the chevron from that attribute.
   */
  protected onRoomActionsToggle(event: ToggleEvent): void {
    this.roomActionsOpen.set(event.newState === 'open');
  }

  /** The status text; CSS draws the matching tick from the bubble's `data-status`. */
  protected receiptStatusLabel(status: 'delivered' | 'read' | 'sent'): string {
    if (status === 'read') {
      return this.isSpanish() ? 'Leído' : 'Read';
    }
    if (status === 'delivered') {
      return this.isSpanish() ? 'Entregado' : 'Delivered';
    }
    return this.isSpanish() ? 'Enviado' : 'Sent';
  }

  protected retryOutboxEntry(room: RoomSummary, entry: OutboxEntry): void {
    const user = this.auth.currentUser();
    if (!user) {
      return;
    }
    void this.retryOutboxEntryAsync(room, user.id, entry);
  }

  protected selectRoom(roomId: string): void {
    this.notice.set('');
    this.leaveRoomError.set('');
    this.addMemberError.set('');
    if (this.selectedRoomId() !== roomId) {
      // Keep the displayed plaintext and failures of the open room only (bounded maps).
      this.retainBindingsOf(roomId);
    }
    this.olderMessages.set([]);
    this.olderPageState.set({ loaded: false, nextBefore: null });
    this.selectedRoomId.set(roomId);
    this.showRoomsMobile.set(false);
    writeRoomIdToHash(roomId);
    this.socket.subscribeRoom(roomId);
    this.scrollToBottom(true);

    const user = this.auth.currentUser();
    const room = this.orderedRooms().find((r) => r.id === roomId);
    if (user && room) {
      void this.crypto.prepareRoomEpoch(room, user.id).catch(() => null);
    }
  }

  protected senderName(senderId: number): string {
    return this.memberNameById().get(senderId) ?? `#${senderId}`;
  }

  protected toggleRoomsMobile(show: boolean): void {
    this.showRoomsMobile.set(show);
    requestAnimationFrame(() => {
      const target = show
        ? this.roomsTitle()?.nativeElement
        : this.roomNameHeading()?.nativeElement;
      target?.focus();
    });
  }

  private async bootstrap(): Promise<void> {
    const user = this.auth.currentUser() ?? (await this.auth.refresh());
    if (!user) {
      await this.router.navigateByUrl('/sign-in', { replaceUrl: true });
      return;
    }
    await Promise.all([
      this.outbox.init(user.id),
      this.crypto.ensureSession(user.id).catch(() => null),
    ]);
    this.socket.connect();
  }

  private async decryptVisible(list: readonly MessageView[], selfId: number): Promise<void> {
    const existing = this.decryptedByBinding();
    const failed = this.undecryptableByBinding();
    // A message whose binding was never checked (even if its id was) goes through decryption again.
    const pending = list
      .filter((m) => {
        const binding = messageBinding(m);
        return !(binding in existing) && !(binding in failed);
      })
      .toSorted((a, b) => a.keyEpoch - b.keyEpoch || a.chainIndex - b.chainIndex);
    if (pending.length === 0) {
      return;
    }
    const updates: Record<string, string> = {};
    const newFailed: Record<string, true> = {};
    for (const msg of pending) {
      // eslint-disable-next-line no-await-in-loop -- sequential ratchet requires ordered decryption
      const text = await this.crypto
        .decryptMessage(msg, selfId, this.memberIdsOf(msg.roomId))
        .catch(() => null);
      if (text === null) {
        newFailed[messageBinding(msg)] = true;
      } else {
        updates[messageBinding(msg)] = text;
      }
    }
    if (Object.keys(updates).length > 0) {
      this.decryptedByBinding.update((prev) => ({ ...prev, ...updates }));
    }
    if (Object.keys(newFailed).length > 0) {
      this.markUndecryptable(Object.keys(newFailed));
    }
  }

  /**
   * `delivered` for the newest other-member message of the open room, whether or not it decrypted
   * or is on screen; `read` is sent only by `flushReads` (S9 F3).
   */
  private emitDeliveredIfNeeded(list: readonly MessageView[], selfId: number): void {
    if (this.socket.connectionState() !== 'connected') {
      return;
    }
    const roomId = this.selectedRoomId();
    if (!roomId) {
      return;
    }
    const newest = newestId(
      list.filter((m) => m.roomId === roomId && m.senderId !== selfId).map((m) => m.id),
    );
    if (newest === null) {
      return;
    }
    const watermark = laterOf(
      this.lastDeliveredByRoom.get(roomId),
      this.lastReadByRoom.get(roomId),
    );
    if (watermark !== undefined && watermark >= newest) {
      return;
    }
    this.lastDeliveredByRoom.set(roomId, newest);
    this.socket.emitReceipt({ kind: 'delivered', messageId: newest, roomId });
  }

  private ensureReadObserver(): IntersectionObserver | null {
    if (this.readObserver === null && typeof IntersectionObserver !== 'undefined') {
      this.readObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              this.visibleRows.add(entry.target);
            } else {
              this.visibleRows.delete(entry.target);
            }
          }
          this.flushReads();
        },
        { threshold: READ_VISIBILITY_THRESHOLD },
      );
    }
    return this.readObserver;
  }

  private async flushAllPendingOutbox(): Promise<void> {
    const user = this.auth.currentUser();
    if (!user || this.socket.connectionState() !== 'connected') {
      return;
    }
    const roomsById = new Map(this.orderedRooms().map((r) => [r.id, r]));
    for (const entry of this.outbox.entries()) {
      const room = roomsById.get(entry.roomId);
      if (entry.status === 'pending' && room) {
        // eslint-disable-next-line no-await-in-loop -- preserve send ordering per room
        await this.flushOutboxEntry(room, user.id, entry);
      }
    }
  }

  private async flushOutboxEntry(
    room: RoomSummary,
    selfId: number,
    entry: OutboxEntry,
  ): Promise<void> {
    if (this.socket.connectionState() !== 'connected') {
      return;
    }
    try {
      let { payload } = entry;
      if (payload?.keyEpoch !== room.keyEpoch) {
        payload = await this.crypto.encryptForRoom(room, selfId, entry.text, entry.idempotencyKey);
        await this.outbox.attachPayload(entry.idempotencyKey, payload);
      }
      this.socket.sendMessage(payload);
    } catch (error: unknown) {
      if (error instanceof RoomKeysNotReadyError) {
        this.notice.set(
          this.isSpanish()
            ? 'Esperando a que todos los miembros abran el chat para intercambiar claves de cifrado.'
            : 'Waiting for all members to open the chat to exchange encryption keys.',
        );
      } else if (error instanceof IdentityKeyChangedError) {
        this.notice.set(this.keyChangeWarningText());
      } else if (error instanceof OwnIdentityKeyMismatchError) {
        this.notice.set(this.securityNoticeText());
      } else {
        await this.outbox.markFailed(
          entry.idempotencyKey,
          this.isSpanish() ? 'No se pudo cifrar ni enviar' : 'Could not encrypt or send',
        );
      }
    }
  }

  /**
   * Sends one `read` receipt for the newest other-member message of the open room that is on screen
   * and decrypted, while the page is visible; the server's watermark covers older ones (S9 F3,
   * legacy `ReadReceiptTracker`). Undecryptable or still-decrypting rows are never observed.
   */
  private flushReads(): void {
    const roomId = this.selectedRoomId();
    const selfId = this.auth.currentUser()?.id;
    if (
      !roomId ||
      selfId === undefined ||
      this.socket.connectionState() !== 'connected' ||
      document.visibilityState !== 'visible'
    ) {
      return;
    }
    const newest = newestId(this.readableOnScreen(roomId, selfId));
    if (newest === null) {
      return;
    }
    const receipts = this.mergedReceipts();
    const serverRead = Object.hasOwn(receipts, selfId) ? receipts[selfId].read : null;
    const watermark = laterOf(this.lastReadByRoom.get(roomId), serverRead ?? undefined);
    if (watermark !== undefined && watermark >= newest) {
      return;
    }
    this.lastReadByRoom.set(roomId, newest);
    this.socket.emitReceipt({ kind: 'read', messageId: newest, roomId });
  }

  /** Hides the Manage room popover if it is still shown and reports it closed. */
  private closeRoomActions(): void {
    const panel = this.roomActionsPanel()?.nativeElement;
    // hidePopover() is a no-op on a hidden popover; jsdom has no popover API at all.
    if (panel?.isConnected && 'hidePopover' in panel) {
      panel.hidePopover();
    }
    this.roomActionsOpen.set(false);
  }

  /** Drops what the page keeps for a room it left: live frames, displayed text, receipts sent. */
  private forgetRoom(roomId: string): void {
    this.liveMessages.update((list) => list.filter((m) => m.roomId !== roomId));
    this.decryptedByBinding.update((prev) => withoutRoom(prev, roomId));
    this.undecryptableByBinding.update((prev) => withoutRoom(prev, roomId));
    this.lastDeliveredByRoom.delete(roomId);
    this.lastReadByRoom.delete(roomId);
  }

  private async handleIncomingMessage(incoming: MessageView): Promise<void> {
    const binding = messageBinding(incoming);
    const cached = this.crypto.getCachedPlaintext(incoming);
    if (cached !== null) {
      this.decryptedByBinding.update((prev) => ({ ...prev, [binding]: cached }));
      this.liveMessages.update((list) => [...list, incoming]);
      return;
    }
    const user = this.auth.currentUser();
    if (user) {
      const text = await this.crypto
        .decryptMessage(incoming, user.id, this.memberIdsOf(incoming.roomId))
        .catch(() => null);
      if (text === null) {
        this.markUndecryptable([binding]);
      } else {
        this.decryptedByBinding.update((prev) => ({ ...prev, [binding]: text }));
      }
    }
    this.liveMessages.update((list) => [...list, incoming]);
  }

  private async handleRoomRotated(roomId: string, keyEpoch: number): Promise<void> {
    await this.crypto.pruneOldEpochs(roomId, keyEpoch).catch(() => null);
    await Promise.all([
      this.queryClient.invalidateQueries({ queryKey: ['rooms'] }),
      this.queryClient.invalidateQueries({ queryKey: ['members', roomId] }),
    ]);
    const user = this.auth.currentUser();
    if (!user) {
      return;
    }
    const updatedRooms = await this.api.listRooms().catch(() => []);
    const rotatedRoom = updatedRooms.find((r) => r.id === roomId);
    if (rotatedRoom) {
      await this.crypto.prepareRoomEpoch(rotatedRoom, user.id).catch(() => null);
      await this.flushAllPendingOutbox();
    }
  }

  private async handleSocketError(err: {
    readonly code: string;
    readonly message: string;
    readonly ref: null | string;
  }): Promise<void> {
    if (!err.ref) {
      return;
    }
    const matching = this.outbox.entries().find((e) => e.idempotencyKey === err.ref);
    if (!matching) {
      return;
    }
    if (err.code === 'conflict') {
      await this.outbox.clearPayload(matching.idempotencyKey);
      await this.queryClient.invalidateQueries({ queryKey: ['rooms'] });
      await this.flushAllPendingOutbox();
      return;
    }
    if (err.code === 'forbidden' || err.code === 'not_found' || err.code === 'validation') {
      await this.outbox.markFailed(matching.idempotencyKey, err.message);
    }
  }

  private readonly onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) {
      void this.auth.refresh().then((user) => {
        if (!user) {
          void this.router.navigateByUrl('/sign-in', { replaceUrl: true });
        }
        return user;
      });
    }
  };

  /**
   * A frame that failed decryption shows no text, whatever was shown for that binding before. Only
   * the failed bindings are touched; the decrypted map is copied only when it held one of them.
   */
  private markUndecryptable(bindings: readonly string[]): void {
    this.decryptedByBinding.update((prev) => {
      if (!bindings.some((binding) => binding in prev)) {
        return prev;
      }
      const failed = new Set(bindings);
      return Object.fromEntries(Object.entries(prev).filter(([binding]) => !failed.has(binding)));
    });
    this.undecryptableByBinding.update((prev) => {
      const next = { ...prev };
      for (const binding of bindings) {
        next[binding] = true;
      }
      return next;
    });
  }

  /** The open room's current members (room.memberIds); unknown room: none. */
  private memberIdsOf(roomId: string): readonly number[] {
    return this.orderedRooms().find((room) => room.id === roomId)?.memberIds ?? [];
  }

  private readonly onVisibilityChange = (): void => {
    this.flushReads();
  };

  /** Ids of the decrypted other-member rows of `roomId` an observer reports on screen now. */
  private readableOnScreen(roomId: string, selfId: number): string[] {
    const decrypted = this.decryptedByBinding();
    const readable = new Set(
      this.messages()
        .filter(
          (m) => m.roomId === roomId && m.senderId !== selfId && messageBinding(m) in decrypted,
        )
        .map((m) => m.id),
    );
    const onScreen: string[] = [];
    for (const row of this.visibleRows) {
      const id = row instanceof HTMLElement ? row.dataset['readId'] : undefined;
      if (!row.isConnected) {
        this.visibleRows.delete(row);
      } else if (id !== undefined && readable.has(id)) {
        onScreen.push(id);
      }
    }
    return onScreen;
  }

  /** Keeps only `roomId`'s entries in the displayed-plaintext and failure maps. */
  private retainBindingsOf(roomId: string): void {
    this.decryptedByBinding.update((prev) => onlyRoom(prev, roomId));
    this.undecryptableByBinding.update((prev) => onlyRoom(prev, roomId));
  }

  private async retryOutboxEntryAsync(
    room: RoomSummary,
    selfId: number,
    entry: OutboxEntry,
  ): Promise<void> {
    await this.outbox.clearPayload(entry.idempotencyKey);
    await this.flushOutboxEntry(room, selfId, { ...entry, payload: undefined, status: 'pending' });
  }

  private scrollToBottom(force = false): void {
    requestAnimationFrame(() => {
      const scroller = this.scrollContainer()?.nativeElement;
      if (!scroller) {
        return;
      }
      if (force || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 80) {
        scroller.scrollTop = scroller.scrollHeight;
      }
    });
  }

  private scrollToBottomIfNear(): void {
    this.scrollToBottom(false);
  }

  /** Observes the rendered rows that may count as read and forgets the ones no longer in the page. */
  private syncReadObserver(): void {
    const observer = this.ensureReadObserver();
    if (!observer) {
      return;
    }
    for (const row of this.observedRows) {
      if (!row.isConnected) {
        observer.unobserve(row);
        this.observedRows.delete(row);
        this.visibleRows.delete(row);
      }
    }
    const scroller = this.scrollContainer()?.nativeElement;
    if (!scroller) {
      return;
    }
    for (const row of scroller.querySelectorAll('[data-read-id]')) {
      if (!this.observedRows.has(row)) {
        this.observedRows.add(row);
        observer.observe(row);
      }
    }
  }
}

function extractApiErrorMessage(error: unknown): null | string {
  if (typeof error === 'object' && error !== null && 'error' in error) {
    const inner = error.error;
    if (
      typeof inner === 'object' &&
      inner !== null &&
      'message' in inner &&
      typeof inner.message === 'string'
    ) {
      return inner.message;
    }
  }
  return null;
}

function formatLeaveRoomError(error: unknown, isSpanish: boolean): string {
  const rawMessage = extractApiErrorMessage(error);
  if (rawMessage === 'A room needs at least 2 members') {
    return isSpanish
      ? 'Una sala necesita al menos 2 miembros.'
      : 'A room needs at least 2 members.';
  }
  if (rawMessage) {
    return rawMessage;
  }
  return isSpanish ? 'No se pudo salir de la sala.' : 'Could not leave the room.';
}

/** The later of two UUIDv7 ids (they compare as strings in creation order). */
function laterOf(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) {
    return b;
  }
  return b === undefined || a >= b ? a : b;
}

/**
 * Display key bound to the whole message (S9 F1, F-22): id, senderId, roomId, createdAt and
 * idempotencyKey, the same fields the crypto service requires before reusing a cached plaintext.
 */
function messageBinding(msg: MessageView): string {
  return JSON.stringify([msg.id, msg.senderId, msg.roomId, msg.createdAt, msg.idempotencyKey]);
}

function newestId(ids: readonly string[]): null | string {
  let newest: null | string = null;
  for (const id of ids) {
    if (newest === null || id > newest) {
      newest = id;
    }
  }
  return newest;
}

function onlyRoom<T>(
  map: Readonly<Record<string, T>>,
  roomId: string,
): Readonly<Record<string, T>> {
  return Object.fromEntries(Object.entries(map).filter(([binding]) => roomOf(binding) === roomId));
}

function readRoomIdFromHash(): null | string {
  const { hash } = window.location;
  if (!hash.startsWith('#room=')) {
    return null;
  }
  // A malformed escape (`%E0`) must not throw, and only a room id (UUID) is used (S9 F6).
  let value: string;
  try {
    value = decodeURIComponent(hash.slice('#room='.length)).trim();
  } catch {
    return null;
  }
  return isRoomId(value) ? value : null;
}

/** The room id inside a `messageBinding` key. */
function roomOf(binding: string): unknown {
  const parsed: unknown = JSON.parse(binding);
  return Array.isArray(parsed) ? parsed[2] : undefined;
}

function withoutRoom<T>(
  map: Readonly<Record<string, T>>,
  roomId: string,
): Readonly<Record<string, T>> {
  return Object.fromEntries(Object.entries(map).filter(([binding]) => roomOf(binding) !== roomId));
}

function writeRoomIdToHash(roomId: string): void {
  const nextHash = `#room=${encodeURIComponent(roomId)}`;
  if (window.location.hash !== nextHash) {
    window.history.replaceState(null, '', nextHash);
  }
}
