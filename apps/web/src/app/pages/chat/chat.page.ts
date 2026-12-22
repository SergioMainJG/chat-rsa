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
            class="bg-field-deep rounded-xl border px-4 py-1.5 text-sm"
            role="status"
            [class.border-danger/45]="socket.connectionState() === 'unauthorized'"
            [class.border-warning/45]="socket.connectionState() !== 'unauthorized'"
            [class.text-danger]="socket.connectionState() === 'unauthorized'"
            [class.text-warning]="socket.connectionState() !== 'unauthorized'"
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
          @if (socket.connectionState() === 'unauthorized') {
            <a
              class="btn btn-neutral min-h-11 rounded-full px-4 text-sm font-semibold no-underline"
              i18n="@@nav.signIn"
              routerLink="/sign-in"
            >
              Entrar
            </a>
          }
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
              #roomsTitle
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
                (click)="toggleRoomsMobile(false)"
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
                    <span class="sr-only" i18n="@@chat.membersCountSr">miembros</span>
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
                    <li>
                      <button
                        class="border-field-line bg-field-deep hover:border-ink-subtle grid min-h-11 w-full cursor-pointer gap-0.5 rounded-xl border px-3 py-2 text-start text-xs transition-colors"
                        type="button"
                        (click)="selectRoom(match.roomId)"
                      >
                        <span class="text-ink-subtle">
                          {{ match.roomName }}
                          @if (match.senderName) {
                            · {{ match.senderName }}
                          }
                          @if (match.formattedTime) {
                            · {{ match.formattedTime }}
                          }
                        </span>
                        <span class="text-ink break-words">{{ match.text }}</span>
                      </button>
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
                (click)="toggleRoomsMobile(true)"
              >
                <span i18n="@@chat.roomsHeading">Salas</span>
              </button>

              <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
                <h2
                  #roomNameHeading
                  class="text-ink truncate text-xl font-semibold tracking-tight"
                  data-room-name
                  tabindex="-1"
                >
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
                    @if (isMemberOnline(room.id, member.id)) {
                      <span class="sr-only" i18n="@@chat.memberOnlineSr">(en línea)</span>
                    } @else {
                      <span class="sr-only" i18n="@@chat.memberOfflineSr">(desconectado)</span>
                    }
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

              <!-- TOFU identity-key change warning banner (S5) -->
              @if (changedMembersForActiveRoom().length > 0) {
                <div
                  class="border-danger/55 bg-field-deep grid basis-full gap-3 rounded-xl border px-4 py-3 text-sm"
                  data-key-warnings
                  role="alert"
                >
                  <p class="text-danger font-medium">
                    {{ keyChangeWarningText() }}
                  </p>
                  <button
                    class="border-danger/55 text-danger hover:bg-danger/15 min-h-10 cursor-pointer justify-self-start rounded-full border bg-transparent px-4 text-xs font-semibold transition-colors"
                    data-trust-keys
                    type="button"
                    (click)="onTrustChangedKeys(room)"
                  >
                    <span i18n="@@chat.trustNewKey">Confiar en la nueva clave</span>
                  </button>
                </div>
              }

              <!-- Own-key mismatch (F-10) or chain-key conflict (F-01) notices -->
              @if (securityNoticeText(); as secNotice) {
                <div
                  class="border-danger/55 bg-field-deep text-danger basis-full rounded-xl border px-4 py-3 text-sm font-medium"
                  data-security-notices
                  role="alert"
                >
                  {{ secNotice }}
                </div>
              }
            </header>

            <!-- Messages scroller (centered reading column + pagination + TanStack Virtual + outbox) -->
            <div #scrollContainer class="overflow-y-auto overscroll-contain px-4 py-5 sm:px-6">
              <div class="mx-auto flex w-full max-w-4xl flex-col gap-3">
                @if (hasOlderMessages()) {
                  <button
                    class="border-field-line text-ink-muted hover:border-ink-subtle hover:text-ink min-h-11 cursor-pointer self-center rounded-full border bg-transparent px-4 text-sm font-semibold transition-colors disabled:opacity-60"
                    data-load-older
                    type="button"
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
                  <p class="text-ink-muted py-12 text-center text-sm" i18n="@@chat.emptyRoom">
                    Aún no hay mensajes. Saluda.
                  </p>
                } @else {
                  @if (messages().length > 0) {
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
                            @if (decryptedByBinding()[bindingOf(msg)]; as text) {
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
                                @if (isOwnMessage(msg)) {
                                  <p
                                    class="justify-self-end text-[0.75rem]"
                                    [class.font-semibold]="messageReceiptStatus(msg) === 'read'"
                                    [class.text-surface]="messageReceiptStatus(msg) === 'read'"
                                    [class.text-surface/80]="messageReceiptStatus(msg) !== 'read'"
                                  >
                                    {{ receiptStatusLabel(messageReceiptStatus(msg)) }}
                                  </p>
                                }
                              </article>
                            } @else if (undecryptableByBinding()[bindingOf(msg)]) {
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

                  <!-- Optimistic pending & failed outbox messages (S9) -->
                  @for (pending of activeRoomOutbox(); track pending.idempotencyKey) {
                    <div class="flex w-full justify-end py-1">
                      <article
                        class="grid max-w-[min(36rem,82%)] gap-1 rounded-[18px_18px_4px_18px] border px-4 py-2"
                        [class.bg-accent/65]="pending.status === 'pending'"
                        [class.bg-transparent]="pending.status === 'failed'"
                        [class.border-danger/60]="pending.status === 'failed'"
                        [class.border-transparent]="pending.status === 'pending'"
                        [class.text-ink]="pending.status === 'failed'"
                        [class.text-surface]="pending.status === 'pending'"
                      >
                        <p class="flex flex-wrap items-baseline gap-x-2 text-xs opacity-80">
                          <span class="font-semibold">{{ auth.currentUser()?.name }}</span>
                          <time class="tabular-nums" [attr.datetime]="pending.createdAt">
                            {{ formatTime(pending.createdAt) }}
                          </time>
                        </p>
                        <p class="text-sm leading-relaxed break-words whitespace-pre-wrap">
                          {{ pending.text }}
                        </p>
                        <div class="flex items-center justify-end gap-2 text-xs">
                          @if (pending.status === 'failed') {
                            <span class="text-danger font-semibold">
                              {{
                                pending.error ||
                                  (isSpanish() ? 'No se pudo enviar' : 'Failed to send')
                              }}
                            </span>
                            <button
                              class="text-ink underline underline-offset-2"
                              type="button"
                              (click)="retryOutboxEntry(room, pending)"
                            >
                              <span i18n="@@chat.retry">Reintentar</span>
                            </button>
                          } @else {
                            <span class="opacity-80" i18n="@@chat.sending">Enviando…</span>
                          }
                        </div>
                      </article>
                    </div>
                  }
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
    const seen = new Set<string>();
    const combined: MessageView[] = [];
    for (const item of [...older, ...history.toReversed(), ...live]) {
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
  private readonly api = inject(MessagingApiService);
  private readonly decryptRetryTick = signal(0);
  private hashRestored = false;
  private readonly lastReceiptSentByRoom = new Map<string, string>();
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
      }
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
      this.emitReceiptsIfNeeded(list, user.id);
      this.scrollToBottomIfNear();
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
    this.socket.disconnect();
  }

  ngOnInit(): void {
    window.addEventListener('pageshow', this.onPageShow);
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

  protected receiptStatusLabel(status: 'delivered' | 'read' | 'sent'): string {
    if (status === 'read') {
      return this.isSpanish() ? '✓✓ Leído' : '✓✓ Read';
    }
    if (status === 'delivered') {
      return this.isSpanish() ? '✓✓ Entregado' : '✓✓ Delivered';
    }
    return this.isSpanish() ? '✓ Enviado' : '✓ Sent';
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
      const text = await this.crypto.decryptMessage(msg, selfId).catch(() => null);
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

  private emitReceiptsIfNeeded(list: readonly MessageView[], selfId: number): void {
    if (this.socket.connectionState() !== 'connected') {
      return;
    }
    const roomId = this.selectedRoomId();
    if (!roomId) {
      return;
    }
    const latestFromPeer = list.findLast((m) => m.senderId !== selfId);
    if (!latestFromPeer) {
      return;
    }
    const alreadySent = this.lastReceiptSentByRoom.get(roomId);
    if (alreadySent && alreadySent >= latestFromPeer.id) {
      return;
    }
    this.lastReceiptSentByRoom.set(roomId, latestFromPeer.id);
    const kind = document.visibilityState === 'visible' ? 'read' : 'delivered';
    this.socket.emitReceipt({ kind, messageId: latestFromPeer.id, roomId });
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
      const text = await this.crypto.decryptMessage(incoming, user.id).catch(() => null);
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

  /** A frame that failed decryption shows no text, whatever was shown for that binding before. */
  private markUndecryptable(bindings: readonly string[]): void {
    const failed = new Set(bindings);
    this.decryptedByBinding.update((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([binding]) => !failed.has(binding))),
    );
    this.undecryptableByBinding.update((prev) => ({
      ...prev,
      ...Object.fromEntries(bindings.map((binding) => [binding, true as const])),
    }));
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

/**
 * Display key bound to the whole message (S9 F1, F-22): id, senderId, roomId, createdAt and
 * idempotencyKey, the same fields the crypto service requires before reusing a cached plaintext.
 */
function messageBinding(msg: MessageView): string {
  return JSON.stringify([msg.id, msg.senderId, msg.roomId, msg.createdAt, msg.idempotencyKey]);
}

function readRoomIdFromHash(): null | string {
  const { hash } = window.location;
  if (!hash.startsWith('#room=')) {
    return null;
  }
  const value = decodeURIComponent(hash.slice('#room='.length)).trim();
  return value.length > 0 ? value : null;
}

function writeRoomIdToHash(roomId: string): void {
  const nextHash = `#room=${encodeURIComponent(roomId)}`;
  if (window.location.hash !== nextHash) {
    window.history.replaceState(null, '', nextHash);
  }
}
