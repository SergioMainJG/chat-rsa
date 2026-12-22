import type { MessageView, RoomSummary } from '@chat-rsa/contracts/messaging';

import { CdkDrag, type CdkDragDrop, CdkDropList, moveItemInArray } from '@angular/cdk/drag-drop';
import {
  Component,
  computed,
  effect,
  type ElementRef,
  inject,
  LOCALE_ID,
  type OnDestroy,
  type OnInit,
  signal,
  viewChild,
} from '@angular/core';
import { form, FormField, required, submit } from '@angular/forms/signals';
import { Router, RouterLink } from '@angular/router';
import { injectDebouncer } from '@tanstack/angular-pacer';
import { injectMutation, injectQuery, QueryClient } from '@tanstack/angular-query';
import { injectVirtualizer } from '@tanstack/angular-virtual';

import { AuthService } from '../../auth/auth.service';
import { ChatCryptoService, RoomKeysNotReadyError } from '../../messaging/chat-crypto.service';
import { MessagingApiService } from '../../messaging/messaging-api.service';
import { MessagingSocketService } from '../../messaging/messaging-socket.service';

@Component({
  imports: [CdkDrag, CdkDropList, FormField, RouterLink],
  selector: 'app-chat-page',
  template: `
    <div
      class="bg-field text-ink grid h-dvh grid-rows-[auto_minmax(0,1fr)_auto]"
      [attr.data-show-rooms]="showRoomsMobile() ? '' : null"
    >
      <a class="skip-link" href="#composer-text" i18n="@@chat.skipToComposer">
        Saltar al cuadro de mensaje
      </a>

      <!-- Chat header (matches original chat.es.html / chat.css) -->
      <header
        class="border-field-line flex min-h-16 flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-3 sm:px-5"
      >
        <a
          class="text-ink flex items-center gap-2.5 text-lg font-bold tracking-tight no-underline"
          routerLink="/"
        >
          <img
            alt=""
            class="size-8 rounded-lg"
            height="32"
            src="assets/isotipo-96.webp"
            width="32"
          />
          <span>Komwasai</span>
        </a>
        <h1 class="sr-only" i18n="@@chat.heading">Chat</h1>

        @if (connectionBanner(); as bannerText) {
          <p
            class="border-warning/45 bg-field-deep text-warning rounded-xl border px-4 py-1.5 text-sm"
            role="status"
          >
            {{ bannerText }}
          </p>
        }

        <div class="ms-auto flex items-center gap-4">
          <a
            class="text-ink-muted hover:text-ink inline-flex min-h-11 items-center text-sm font-medium no-underline transition-colors"
            [attr.href]="switchLocaleHref()"
            [attr.hreflang]="otherLocale()"
            [attr.lang]="otherLocale()"
          >
            {{ otherLocaleLabel() }}
          </a>
          <button
            class="border-field-line text-ink hover:border-ink-subtle min-h-11 cursor-pointer rounded-full border bg-transparent px-4 text-sm font-semibold transition-colors disabled:opacity-60"
            type="button"
            [attr.aria-busy]="signingOut() ? 'true' : null"
            [disabled]="signingOut()"
            (click)="onSignOut()"
          >
            <span i18n="@@auth.signOut">Cerrar sesión</span>
          </button>
        </div>
      </header>

      <!-- Main two-pane workspace -->
      <div class="grid min-h-0 grid-cols-1 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <!-- Sidebar: rooms, new room panel, local message search -->
        <aside
          aria-label="Salas"
          class="border-field-line bg-field-deep flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain border-r px-4 py-5"
          id="rooms-sidebar"
          i18n-aria-label="@@chat.roomsAria"
          [class.hidden]="activeRoom() && !showRoomsMobile()"
          [class.lg:flex]="true"
        >
          <div class="flex items-center justify-between gap-3 px-2">
            <h2
              class="text-ink text-lg font-semibold tracking-tight"
              id="rooms-title"
              i18n="@@chat.roomsHeading"
              tabindex="-1"
            >
              Salas
            </h2>
            @if (activeRoom()) {
              <button
                class="border-field-line text-ink inline-flex min-h-11 items-center rounded-full border px-3 text-sm font-semibold lg:hidden"
                type="button"
                (click)="showRoomsMobile.set(false)"
              >
                <span i18n="@@chat.backToRoom">Volver a la sala</span>
              </button>
            }
          </div>

          <ul
            aria-label="Lista de salas"
            cdkDropList
            class="grid gap-1"
            i18n-aria-label="@@chat.roomListAria"
            (cdkDropListDropped)="onRoomDrop($event)"
          >
            @for (room of orderedRooms(); track room.id) {
              <li cdkDrag>
                <button
                  class="text-ink hover:bg-field-raised flex min-h-[52px] w-full cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-start transition-colors"
                  type="button"
                  [attr.aria-current]="selectedRoomId() === room.id ? 'true' : null"
                  [class.bg-accent]="selectedRoomId() === room.id"
                  [class.font-semibold]="selectedRoomId() === room.id"
                  (click)="selectRoom(room.id)"
                >
                  <span class="min-w-0 truncate">{{ room.name }}</span>
                  <span
                    class="shrink-0 text-xs tabular-nums"
                    [class.text-ink-muted]="selectedRoomId() === room.id"
                    [class.text-ink-subtle]="selectedRoomId() !== room.id"
                  >
                    {{ room.memberIds.length }}
                  </span>
                </button>
              </li>
            } @empty {
              <li class="text-ink-subtle px-2 text-xs leading-relaxed" i18n="@@chat.noRooms">
                Aún no tienes salas. Crea una abajo.
              </li>
            }
          </ul>

          <!-- Collapsible New Room panel -->
          <details class="border-field-line bg-field rounded-2xl border p-4">
            <summary
              class="text-ink flex min-h-11 cursor-pointer list-none items-center justify-between font-semibold"
              i18n="@@chat.newRoomTitle"
            >
              Nueva sala
            </summary>
            <form class="mt-3 grid gap-3" novalidate (submit)="onCreateRoom($event)">
              <div class="grid gap-1.5">
                <label
                  class="text-ink text-sm font-semibold"
                  for="room-name"
                  i18n="@@chat.newRoomNameLabel"
                >
                  Nombre de la sala
                </label>
                <input
                  autocomplete="off"
                  class="bg-surface text-on-surface placeholder:text-on-surface-muted min-h-11 w-full rounded-xl px-3 py-2 text-sm"
                  id="room-name"
                  type="text"
                  [formField]="createRoomForm.name"
                />
              </div>
              <div class="grid gap-1.5">
                <label
                  class="text-ink text-sm font-semibold"
                  for="room-members"
                  i18n="@@chat.newRoomMembersLabel"
                >
                  Miembros
                </label>
                <input
                  aria-describedby="room-members-hint"
                  autocapitalize="none"
                  autocomplete="off"
                  autocorrect="off"
                  class="bg-surface text-on-surface placeholder:text-on-surface-muted min-h-11 w-full rounded-xl px-3 py-2 text-sm"
                  id="room-members"
                  spellcheck="false"
                  type="text"
                  [formField]="createRoomForm.memberNames"
                />
                <p
                  class="text-ink-subtle text-xs leading-snug"
                  id="room-members-hint"
                  i18n="@@chat.newRoomMembersHint"
                >
                  Nombres de usuario, separados por comas o espacios.
                </p>
              </div>
              @if (createRoomError()) {
                <p class="text-danger text-xs font-medium" role="alert">{{ createRoomError() }}</p>
              }
              <button
                class="btn btn-neutral min-h-11 justify-self-start rounded-full px-5 text-sm font-semibold"
                type="submit"
                [disabled]="createRoomMutation.isPending()"
              >
                <span i18n="@@chat.createRoomButton">Crear sala</span>
              </button>
            </form>
          </details>

          <!-- Local search over decrypted messages on this device -->
          <search class="border-field-line bg-field rounded-2xl border p-4">
            <div class="grid gap-1.5">
              <label
                class="text-ink text-sm font-semibold"
                for="search-query"
                i18n="@@chat.searchLabel"
              >
                Buscar mensajes
              </label>
              <input
                aria-describedby="search-hint"
                autocomplete="off"
                class="bg-surface text-on-surface placeholder:text-on-surface-muted min-h-11 w-full rounded-xl px-3 py-2 text-sm"
                id="search-query"
                type="search"
                [value]="searchInput()"
                (input)="onSearchInput($event)"
              />
              <p
                class="text-ink-subtle text-xs leading-snug"
                id="search-hint"
                i18n="@@chat.searchHint"
              >
                Solo busca en los mensajes descifrados en este dispositivo.
              </p>
            </div>
            @if (debouncedSearch()) {
              @if (searchMatches().length > 0) {
                <ol
                  aria-label="Resultados de búsqueda"
                  class="mt-3 grid gap-2"
                  i18n-aria-label="@@chat.searchResultsAria"
                >
                  @for (match of searchMatches(); track match.id) {
                    <li class="border-field-line bg-field-deep rounded-xl border px-3 py-2 text-xs">
                      <p class="text-ink-subtle">
                        {{ match.senderName }} · {{ match.formattedTime }}
                      </p>
                      <p class="text-ink mt-0.5 break-words">{{ match.text }}</p>
                    </li>
                  }
                </ol>
              } @else {
                <p class="text-ink-subtle mt-3 text-xs" i18n="@@chat.searchEmpty">
                  No hay mensajes que coincidan en este dispositivo.
                </p>
              }
            }
          </search>
        </aside>

        <!-- Active room or placeholder -->
        @if (activeRoom(); as room) {
          <main
            aria-label="Mensajes de la sala"
            class="grid min-h-0 grid-rows-[auto_minmax(0,1fr)_auto_auto]"
            id="main"
            i18n-aria-label="@@chat.messagesAria"
            tabindex="-1"
            [class.hidden]="showRoomsMobile()"
            [class.lg:grid]="true"
          >
            <!-- Room header -->
            <header
              class="border-field-line relative flex flex-wrap items-center gap-x-5 gap-y-2 border-b px-4 py-3 sm:px-5"
            >
              <button
                aria-controls="rooms-sidebar"
                class="border-field-line text-ink inline-flex min-h-11 items-center rounded-full border px-3 text-sm font-semibold lg:hidden"
                type="button"
                [attr.aria-expanded]="showRoomsMobile()"
                (click)="showRoomsMobile.set(true)"
              >
                <span i18n="@@chat.roomsHeading">Salas</span>
              </button>

              <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
                <h2 class="text-ink truncate text-xl font-semibold tracking-tight">
                  {{ room.name }}
                </h2>
                <p
                  class="bg-field-deep text-ok rounded-full px-3 py-1 text-xs font-semibold tracking-wide whitespace-nowrap"
                >
                  @if (crypto.identityReady()) {
                    <span i18n="@@chat.e2eeTag">Cifrado de extremo a extremo</span>
                  } @else {
                    <span i18n="@@chat.e2eeInitializing">Inicializando claves E2EE…</span>
                  }
                </p>
              </div>

              <ul
                aria-label="Miembros"
                class="text-ink-muted flex flex-wrap gap-x-4 gap-y-1 text-sm"
                i18n-aria-label="@@chat.membersAria"
              >
                @for (member of roomMembers(); track member.id) {
                  <li class="inline-flex items-center gap-2 whitespace-nowrap">
                    <span
                      aria-hidden="true"
                      class="size-2 rounded-full border-[1.5px]"
                      [class.bg-ok]="isMemberOnline(room.id, member.id)"
                      [class.border-ink-subtle]="!isMemberOnline(room.id, member.id)"
                      [class.border-ok]="isMemberOnline(room.id, member.id)"
                    ></span>
                    <span>{{ member.name }}</span>
                  </li>
                }
              </ul>

              <div class="ms-auto">
                <button
                  class="border-field-line text-ink hover:border-ink-subtle inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-full border bg-transparent px-4 text-sm font-semibold transition-colors"
                  popovertarget="room-actions-panel"
                  type="button"
                >
                  <span i18n="@@chat.manageRoom">Administrar sala</span>
                </button>
                <div
                  class="border-field-line bg-field-raised text-ink m-auto w-[min(22rem,calc(100vw-2rem))] rounded-2xl border p-5 shadow-2xl"
                  id="room-actions-panel"
                  popover="auto"
                >
                  <form class="grid gap-3" novalidate (submit)="onAddMember($event)">
                    <div class="grid gap-1.5">
                      <label
                        class="text-ink text-sm font-semibold"
                        for="add-member-name"
                        i18n="@@chat.addMemberLabel"
                      >
                        Agregar miembro
                      </label>
                      <input
                        autocapitalize="none"
                        autocomplete="off"
                        autocorrect="off"
                        class="bg-surface text-on-surface min-h-11 w-full rounded-xl px-3 py-2 text-sm"
                        id="add-member-name"
                        spellcheck="false"
                        type="text"
                        [formField]="addMemberForm.name"
                      />
                    </div>
                    @if (addMemberError()) {
                      <p class="text-danger text-xs font-medium" role="alert">
                        {{ addMemberError() }}
                      </p>
                    }
                    <button
                      class="btn btn-neutral min-h-11 justify-self-start rounded-full px-5 text-sm font-semibold"
                      type="submit"
                      [disabled]="addMemberMutation.isPending()"
                    >
                      <span i18n="@@chat.addMemberButton">Agregar</span>
                    </button>
                  </form>

                  <div class="border-field-line mt-4 grid gap-2 border-t pt-4">
                    @if (leaveRoomError()) {
                      <p class="text-danger text-xs font-medium" role="alert">
                        {{ leaveRoomError() }}
                      </p>
                    }
                    <button
                      class="border-danger/55 text-danger hover:bg-danger/15 min-h-11 cursor-pointer justify-self-start rounded-full border bg-transparent px-4 text-sm font-semibold transition-colors"
                      type="button"
                      [disabled]="leaveRoomMutation.isPending()"
                      (click)="onLeaveRoom(room.id)"
                    >
                      <span i18n="@@chat.leaveRoom">Salir de la sala</span>
                    </button>
                  </div>
                </div>
              </div>
            </header>

            <!-- Messages scroller (centered reading column + TanStack Virtual) -->
            <div #scrollContainer class="overflow-y-auto overscroll-contain px-4 py-5 sm:px-6">
              <div class="mx-auto flex w-full max-w-4xl flex-col gap-3">
                @if (messages().length === 0) {
                  <p class="text-ink-muted py-12 text-center text-sm" i18n="@@chat.emptyRoom">
                    Aún no hay mensajes. Saluda.
                  </p>
                } @else {
                  <div
                    aria-label="Mensajes"
                    class="relative w-full"
                    i18n-aria-label="@@chat.messagesListAria"
                    role="log"
                    [style.height.px]="virtualizer.getTotalSize()"
                  >
                    @for (row of virtualizer.getVirtualItems(); track row.key) {
                      @if (messages()[row.index]; as msg) {
                        <div
                          class="absolute top-0 left-0 flex w-full py-1"
                          [class.justify-end]="isOwnMessage(msg)"
                          [class.justify-start]="!isOwnMessage(msg)"
                          [style.transform]="'translateY(' + row.start + 'px)'"
                        >
                          @if (decryptedById()[msg.id]; as text) {
                            <article
                              class="grid max-w-[min(36rem,82%)] gap-1 px-4 py-2"
                              [class.bg-accent]="isOwnMessage(msg)"
                              [class.bg-surface-soft]="!isOwnMessage(msg)"
                              [class.rounded-[18px_18px_18px_4px]]="!isOwnMessage(msg)"
                              [class.rounded-[18px_18px_4px_18px]]="isOwnMessage(msg)"
                              [class.text-on-surface]="!isOwnMessage(msg)"
                              [class.text-surface]="isOwnMessage(msg)"
                            >
                              <p
                                class="flex flex-wrap items-baseline gap-x-2 text-xs"
                                [class.text-on-surface-muted]="!isOwnMessage(msg)"
                                [class.text-surface/80]="isOwnMessage(msg)"
                              >
                                <span class="font-semibold">{{ senderName(msg.senderId) }}</span>
                                <time class="tabular-nums" [attr.datetime]="msg.createdAt">
                                  {{ formatTime(msg.createdAt) }}
                                </time>
                              </p>
                              <p class="text-sm leading-relaxed break-words whitespace-pre-wrap">
                                {{ text }}
                              </p>
                            </article>
                          } @else if (undecryptableById()[msg.id]) {
                            <article
                              class="border-ink-subtle text-ink-muted grid max-w-[min(36rem,82%)] gap-1 rounded-[18px_18px_18px_4px] border border-dashed bg-transparent px-4 py-2"
                            >
                              <p
                                class="text-ink-subtle flex flex-wrap items-baseline gap-x-2 text-xs"
                              >
                                <span class="font-semibold">{{ senderName(msg.senderId) }}</span>
                                <time class="tabular-nums" [attr.datetime]="msg.createdAt">
                                  {{ formatTime(msg.createdAt) }}
                                </time>
                              </p>
                              <p class="text-sm italic" i18n="@@chat.encryptedFallback">
                                Mensaje cifrado (sin clave local)
                              </p>
                            </article>
                          } @else {
                            <article
                              class="grid max-w-[min(36rem,82%)] gap-1 px-4 py-2 opacity-75"
                              [class.bg-accent]="isOwnMessage(msg)"
                              [class.bg-surface-soft]="!isOwnMessage(msg)"
                              [class.rounded-[18px_18px_18px_4px]]="!isOwnMessage(msg)"
                              [class.rounded-[18px_18px_4px_18px]]="isOwnMessage(msg)"
                              [class.text-on-surface]="!isOwnMessage(msg)"
                              [class.text-surface]="isOwnMessage(msg)"
                            >
                              <p
                                class="flex flex-wrap items-baseline gap-x-2 text-xs"
                                [class.text-on-surface-muted]="!isOwnMessage(msg)"
                                [class.text-surface/80]="isOwnMessage(msg)"
                              >
                                <span class="font-semibold">{{ senderName(msg.senderId) }}</span>
                                <time class="tabular-nums" [attr.datetime]="msg.createdAt">
                                  {{ formatTime(msg.createdAt) }}
                                </time>
                              </p>
                              <p class="text-sm opacity-70" i18n="@@chat.decrypting">
                                Descifrando…
                              </p>
                            </article>
                          }
                        </div>
                      }
                    }
                  </div>
                }
              </div>
            </div>

            <!-- Typing indicator -->
            @if (typingText(); as typing) {
              <p
                class="text-ink-subtle mx-auto w-full max-w-4xl px-4 pb-2 text-xs sm:px-6"
                role="status"
              >
                {{ typing }}
              </p>
            } @else {
              <div></div>
            }

            <!-- Composer -->
            <form
              aria-label="Enviar un mensaje"
              class="border-field-line border-t px-4 py-3 sm:px-6"
              i18n-aria-label="@@chat.composerAria"
              novalidate
              (submit)="onComposeSubmit($event)"
            >
              <div class="mx-auto grid max-w-4xl grid-cols-[minmax(0,1fr)_auto] items-end gap-3">
                <label class="sr-only" for="composer-text" i18n="@@chat.composeLabel">
                  Mensaje
                </label>
                <textarea
                  autocomplete="off"
                  class="bg-surface text-on-surface placeholder:text-on-surface-muted max-h-48 min-h-14 w-full resize-none rounded-[20px] px-4 py-3 text-sm leading-relaxed"
                  id="composer-text"
                  i18n-placeholder="@@chat.composePlaceholder"
                  placeholder="Escribe un mensaje. Enter envía, Mayús+Enter agrega una línea."
                  rows="2"
                  [formField]="composeForm.text"
                  (input)="onComposerInput()"
                  (keydown)="onComposerKeydown($event)"
                ></textarea>
                <button
                  class="btn btn-primary hover:bg-ok hover:text-field-deep min-h-14 min-w-24 rounded-full border-0 px-6 text-sm font-semibold transition-colors"
                  type="submit"
                  [disabled]="sending()"
                >
                  <span i18n="@@chat.sendButton">Enviar</span>
                </button>
              </div>
            </form>
          </main>
        } @else {
          <section
            class="text-ink-muted hidden place-items-center p-8 text-center text-base text-balance lg:grid"
            id="main"
            tabindex="-1"
          >
            <p i18n="@@chat.pickRoomHint">Elige una sala, o crea una, para empezar a chatear.</p>
          </section>
        }
      </div>

      <!-- Bottom status/error notice bar -->
      @if (notice()) {
        <p
          class="border-field-line bg-field-deep text-danger border-t px-5 py-3 text-xs font-medium"
          role="status"
        >
          {{ notice() }}
        </p>
      } @else {
        <div></div>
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

  protected readonly composeModel = signal({ text: '' });
  protected readonly composeForm = form(this.composeModel, (path) => {
    required(path.text);
  });

  private readonly locale = inject(LOCALE_ID);
  protected readonly isSpanish = computed(() => this.locale.toLowerCase().startsWith('es'));
  protected readonly socket = inject(MessagingSocketService);
  protected readonly connectionBanner = computed(() => {
    const state = this.socket.connectionState();
    if (state === 'connected') {
      return '';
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
  protected readonly crypto = inject(ChatCryptoService);

  protected readonly debouncedSearch = signal('');

  protected readonly decryptedById = signal<Readonly<Record<string, string>>>({});

  protected readonly leaveRoomError = signal('');
  protected readonly leaveRoomMutation = injectMutation(() => ({
    mutationFn: async (roomId: string) => this.api.leaveRoom(roomId),
    onSuccess: async (_room: RoomSummary, roomId: string) => {
      await this.crypto.deleteRoomKeys(roomId).catch(() => null);
      this.selectedRoomId.set(null);
      this.showRoomsMobile.set(true);
      await this.queryClient.invalidateQueries({ queryKey: ['rooms'] });
    },
  }));

  protected readonly liveMessages = signal<readonly MessageView[]>([]);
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
  protected readonly messagesQuery = injectQuery(() => {
    const roomId = this.selectedRoomId();
    return {
      enabled: roomId !== null && this.auth.currentUser() !== null,
      queryFn: async () => this.api.listMessages(roomId ?? ''),
      queryKey: ['messages', roomId] as const,
    };
  });
  protected readonly messages = computed(() => {
    const roomId = this.selectedRoomId();
    const history = this.messagesQuery.data()?.messages ?? [];
    const live = this.liveMessages().filter((m) => m.roomId === roomId);
    const seen = new Set<string>();
    const combined: MessageView[] = [];
    for (const item of [...history.toReversed(), ...live]) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        combined.push(item);
      }
    }
    return combined;
  });
  protected readonly notice = signal('');
  protected readonly otherLocale = computed(() => (this.isSpanish() ? 'en' : 'es'));

  protected readonly otherLocaleLabel = computed(() => (this.isSpanish() ? 'English' : 'Español'));

  protected readonly scrollContainer = viewChild<ElementRef<HTMLDivElement>>('scrollContainer');
  protected readonly searchInput = signal('');
  protected readonly searchMatches = computed(() => {
    const term = this.debouncedSearch();
    if (!term) {
      return [];
    }
    const decrypted = this.decryptedById();
    const matches: Array<{
      formattedTime: string;
      id: string;
      senderName: string;
      text: string;
    }> = [];
    for (const msg of this.messages()) {
      const text = decrypted[msg.id];
      if (typeof text === 'string' && text.toLowerCase().includes(term)) {
        matches.push({
          formattedTime: this.formatTime(msg.createdAt),
          id: msg.id,
          senderName: this.senderName(msg.senderId),
          text,
        });
      }
    }
    return matches;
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
  protected readonly undecryptableById = signal<Readonly<Record<string, true>>>({});

  protected readonly virtualizer = injectVirtualizer(() => ({
    count: this.messages().length,
    estimateSize: () => 86,
    overscan: 8,
    scrollElement: this.scrollContainer(),
  }));

  private readonly api = inject(MessagingApiService);

  private readonly decryptRetryTick = signal(0);

  private readonly queryClient = inject(QueryClient);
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

  constructor() {
    effect(() => {
      const incoming = this.socket.latestMessage();
      if (incoming) {
        void this.handleIncomingMessage(incoming);
      }
    });

    effect(() => {
      const ev = this.socket.senderKeysAvailable();
      if (ev) {
        this.crypto.invalidateEnvelopes(ev.roomId, ev.keyEpoch);
        this.undecryptableById.set({});
        this.decryptRetryTick.update((n) => n + 1);
      }
    });

    effect(() => {
      const ev = this.socket.roomRotated();
      if (ev) {
        void this.queryClient.invalidateQueries({ queryKey: ['rooms'] });
        void this.queryClient.invalidateQueries({ queryKey: ['members', ev.roomId] });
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
    });
  }

  ngOnDestroy(): void {
    this.socket.disconnect();
  }

  ngOnInit(): void {
    void this.bootstrap();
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
        const payload = await this.crypto.encryptForRoom(room, user.id, text);
        this.socket.sendMessage(payload);
        this.socket.emitTyping({ active: false, roomId: room.id });
        this.composeModel.set({ text: '' });
      } catch (error: unknown) {
        if (error instanceof RoomKeysNotReadyError) {
          this.notice.set(
            this.isSpanish()
              ? 'Esperando a que todos los miembros abran el chat para intercambiar claves de cifrado.'
              : 'Waiting for all members to open the chat to exchange encryption keys.',
          );
        } else {
          this.notice.set(
            this.isSpanish()
              ? 'No se pudo cifrar ni enviar el mensaje.'
              : 'Could not encrypt or send message.',
          );
        }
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
      await this.auth.signOut();
      await this.router.navigateByUrl('/sign-in');
    } finally {
      this.signingOut.set(false);
    }
  }

  protected selectRoom(roomId: string): void {
    this.notice.set('');
    this.leaveRoomError.set('');
    this.addMemberError.set('');
    this.selectedRoomId.set(roomId);
    this.showRoomsMobile.set(false);
    this.socket.subscribeRoom(roomId);

    const user = this.auth.currentUser();
    const room = this.orderedRooms().find((r) => r.id === roomId);
    if (user && room) {
      // Proactively prepare and upload sender keys so contacts can decrypt immediately.
      void this.crypto.prepareRoomEpoch(room, user.id).catch(() => null);
    }
  }

  protected senderName(senderId: number): string {
    return this.memberNameById().get(senderId) ?? `#${senderId}`;
  }

  private async bootstrap(): Promise<void> {
    const user = this.auth.currentUser() ?? (await this.auth.refresh());
    if (!user) {
      await this.router.navigateByUrl('/sign-in');
      return;
    }
    await this.crypto.ensureSession(user.id).catch(() => null);
    this.socket.connect();
  }

  private async decryptVisible(list: readonly MessageView[], selfId: number): Promise<void> {
    const existing = this.decryptedById();
    const failed = this.undecryptableById();
    const pending = list
      .filter((m) => !(m.id in existing) && !(m.id in failed))
      .toSorted((a, b) => a.keyEpoch - b.keyEpoch || a.chainIndex - b.chainIndex);
    if (pending.length === 0) {
      return;
    }
    const updates: Record<string, string> = {};
    const newFailed: Record<string, true> = {};
    // Decrypt sequentially in (keyEpoch, chainIndex) order so the HKDF ratchet advances deterministically.
    for (const msg of pending) {
      // eslint-disable-next-line no-await-in-loop -- sequential ratchet requires ordered decryption
      const text = await this.crypto.decryptMessage(msg, selfId).catch(() => null);
      if (text === null) {
        newFailed[msg.id] = true;
      } else {
        updates[msg.id] = text;
      }
    }
    if (Object.keys(updates).length > 0) {
      this.decryptedById.update((prev) => ({ ...prev, ...updates }));
    }
    if (Object.keys(newFailed).length > 0) {
      this.undecryptableById.update((prev) => ({ ...prev, ...newFailed }));
    }
  }

  private async handleIncomingMessage(incoming: MessageView): Promise<void> {
    const cached = this.crypto.getCachedPlaintext(incoming.id, incoming.idempotencyKey);
    if (cached !== null) {
      this.decryptedById.update((prev) => ({ ...prev, [incoming.id]: cached }));
      this.liveMessages.update((list) => [...list, incoming]);
      return;
    }
    const user = this.auth.currentUser();
    if (user) {
      const text = await this.crypto.decryptMessage(incoming, user.id).catch(() => null);
      if (text === null) {
        this.undecryptableById.update((prev) => ({ ...prev, [incoming.id]: true }));
      } else {
        this.decryptedById.update((prev) => ({ ...prev, [incoming.id]: text }));
      }
    }
    this.liveMessages.update((list) => [...list, incoming]);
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
