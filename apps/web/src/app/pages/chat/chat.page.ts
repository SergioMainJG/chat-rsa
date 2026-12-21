import type { MessageView, RoomSummary } from '@chat-rsa/contracts/messaging';

import { CdkDrag, type CdkDragDrop, CdkDropList, moveItemInArray } from '@angular/cdk/drag-drop';
import {
  Component,
  computed,
  effect,
  type ElementRef,
  inject,
  type OnDestroy,
  type OnInit,
  signal,
  viewChild,
} from '@angular/core';
import { form, FormField, required, submit } from '@angular/forms/signals';
import { Router } from '@angular/router';
import { injectDebouncer } from '@tanstack/angular-pacer';
import { injectMutation, injectQuery, QueryClient } from '@tanstack/angular-query';
import { injectVirtualizer } from '@tanstack/angular-virtual';

import { AuthService } from '../../auth/auth.service';
import { ChatCryptoService } from '../../messaging/chat-crypto.service';
import { MessagingApiService } from '../../messaging/messaging-api.service';
import { MessagingSocketService } from '../../messaging/messaging-socket.service';
import { PublicHeader } from '../../shared/public-header';

@Component({
  imports: [CdkDrag, CdkDropList, FormField, PublicHeader],
  selector: 'app-chat-page',
  template: `
    <div class="bg-base-100 text-base-content flex min-h-dvh flex-col">
      <app-public-header pagePath="/chat" [showSignUp]="false" />

      <main
        class="mx-auto grid w-full max-w-6xl flex-1 grid-cols-1 gap-4 px-4 py-6 sm:px-6 lg:grid-cols-[300px_1fr]"
        id="main"
        tabindex="-1"
      >
        <!-- Sidebar: Rooms with @angular/cdk drag-and-drop + TanStack Pacer debounced filter -->
        <aside
          aria-label="Salas de chat"
          class="card border-field-line bg-base-200/80 flex flex-col gap-4 border p-4"
          i18n-aria-label="@@chat.roomsAria"
        >
          <div class="flex items-center justify-between gap-2">
            <div>
              <h1 class="text-base-content text-lg font-bold tracking-tight" i18n="@@chat.title">
                Conversaciones
              </h1>
              @if (auth.currentUser(); as user) {
                <p class="text-ink-subtle text-xs">{{ user.name }}</p>
              }
            </div>
            <button
              class="btn btn-neutral btn-xs min-h-9 rounded-full px-3 text-xs font-semibold"
              type="button"
              [disabled]="signingOut()"
              (click)="onSignOut()"
            >
              <span i18n="@@auth.signOut">Cerrar sesión</span>
            </button>
          </div>

          <div class="space-y-1">
            <label class="sr-only" for="room-filter" i18n="@@chat.filterRoomsLabel">
              Filtrar salas
            </label>
            <input
              class="input input-sm border-field-line bg-base-100 text-base-content placeholder:text-ink-subtle w-full border text-sm"
              id="room-filter"
              i18n-placeholder="@@chat.filterRoomsPlaceholder"
              placeholder="Buscar sala…"
              type="search"
              [value]="filterInput()"
              (input)="onFilterInput($event)"
            />
          </div>

          <ul
            aria-label="Lista de salas"
            cdkDropList
            class="flex-1 space-y-1.5 overflow-y-auto"
            i18n-aria-label="@@chat.roomListAria"
            (cdkDropListDropped)="onRoomDrop($event)"
          >
            @for (room of filteredRooms(); track room.id) {
              <li cdkDrag>
                <button
                  class="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm font-medium transition-colors"
                  type="button"
                  [attr.aria-current]="selectedRoomId() === room.id ? 'true' : null"
                  [class.bg-primary]="selectedRoomId() === room.id"
                  [class.bg-base-300/60]="selectedRoomId() !== room.id"
                  [class.text-base-content]="true"
                  (click)="selectRoom(room.id)"
                >
                  <span class="truncate">{{ room.name }}</span>
                  <span class="text-ink-subtle text-xs">E{{ room.keyEpoch }}</span>
                </button>
              </li>
            } @empty {
              <li class="text-ink-subtle px-2 py-4 text-xs" i18n="@@chat.noRooms">
                Todavía no tienes salas. Crea una abajo.
              </li>
            }
          </ul>

          <!-- Create room Signal Form -->
          <form
            class="border-field-line space-y-2 border-t pt-3"
            novalidate
            (submit)="onCreateRoom($event)"
          >
            <p class="text-base-content text-xs font-semibold" i18n="@@chat.newRoomTitle">
              Nueva sala
            </p>
            <label class="sr-only" for="new-room-name" i18n="@@chat.newRoomNameLabel">
              Nombre de la sala
            </label>
            <input
              class="input input-sm border-field-line bg-base-100 text-base-content placeholder:text-ink-subtle w-full border text-sm"
              id="new-room-name"
              i18n-placeholder="@@chat.newRoomNamePlaceholder"
              placeholder="Nombre de la sala"
              type="text"
              [formField]="createRoomForm.name"
            />
            <label class="sr-only" for="new-room-member" i18n="@@chat.newRoomMemberLabel">
              Usuario a invitar
            </label>
            <input
              class="input input-sm border-field-line bg-base-100 text-base-content placeholder:text-ink-subtle w-full border text-sm"
              id="new-room-member"
              i18n-placeholder="@@chat.newRoomMemberPlaceholder"
              placeholder="Usuario a invitar"
              type="text"
              [formField]="createRoomForm.memberName"
            />
            @if (createRoomError()) {
              <p class="text-error text-xs" role="alert">{{ createRoomError() }}</p>
            }
            <button
              class="btn btn-primary btn-sm min-h-10 w-full rounded-full text-xs font-semibold"
              type="submit"
              [disabled]="createRoomMutation.isPending()"
            >
              <span i18n="@@chat.createRoomButton">Crear sala</span>
            </button>
          </form>
        </aside>

        <!-- Main conversation panel with TanStack Virtual -->
        <section
          aria-label="Mensajes de la sala"
          class="card border-field-line bg-base-200/60 flex min-h-[60vh] flex-col border"
          i18n-aria-label="@@chat.messagesAria"
        >
          <header
            class="border-field-line flex items-center justify-between gap-3 border-b px-5 py-3.5"
          >
            <div>
              <h2 class="text-base-content text-base font-semibold">
                @if (activeRoom(); as room) {
                  {{ room.name }}
                } @else {
                  <span i18n="@@chat.selectRoomHeading">Selecciona una sala</span>
                }
              </h2>
              <p class="text-ink-subtle text-xs">
                @if (crypto.identityReady()) {
                  <span i18n="@@chat.e2eeActive">Cifrado de extremo a extremo activo</span>
                } @else {
                  <span i18n="@@chat.e2eeInitializing">Inicializando claves E2EE…</span>
                }
              </p>
            </div>
            <span
              class="border-field-line bg-base-300 text-ink-muted rounded-full border px-3 py-1 text-xs"
            >
              {{ socket.connectionState() }}
            </span>
          </header>

          <div #scrollContainer class="flex-1 overflow-y-auto px-5 py-4">
            @if (activeRoom()) {
              @if (messages().length === 0) {
                <p class="text-ink-subtle py-8 text-center text-sm" i18n="@@chat.emptyRoom">
                  No hay mensajes cifrados todavía en esta sala.
                </p>
              } @else {
                <div class="relative w-full" [style.height.px]="virtualizer.getTotalSize()">
                  @for (row of virtualizer.getVirtualItems(); track row.key) {
                    @if (messages()[row.index]; as msg) {
                      <article
                        class="absolute top-0 left-0 w-full py-1.5"
                        [style.transform]="'translateY(' + row.start + 'px)'"
                      >
                        <div class="border-field-line bg-base-300/70 rounded-xl border px-4 py-2.5">
                          <div
                            class="text-ink-subtle flex items-center justify-between gap-2 text-xs"
                          >
                            <span>#{{ msg.senderId }} · E{{ msg.keyEpoch }}</span>
                            <time [attr.datetime]="msg.createdAt">{{ msg.createdAt }}</time>
                          </div>
                          <p class="text-base-content mt-1 text-sm leading-relaxed">
                            @if (decryptedById()[msg.id]; as text) {
                              {{ text }}
                            } @else {
                              <span class="text-ink-subtle italic" i18n="@@chat.encryptedFallback">
                                Mensaje cifrado (sin clave local)
                              </span>
                            }
                          </p>
                        </div>
                      </article>
                    }
                  }
                </div>
              }
            } @else {
              <p class="text-ink-subtle py-12 text-center text-sm" i18n="@@chat.pickRoomHint">
                Elige una conversación de la columna izquierda para ver su historial.
              </p>
            }
          </div>

          <form
            class="border-field-line flex items-center gap-2 border-t p-3"
            novalidate
            (submit)="onComposeSubmit($event)"
          >
            <label class="sr-only" for="compose-input" i18n="@@chat.composeLabel">
              Escribe un mensaje
            </label>
            <input
              class="input input-sm border-field-line bg-base-100 text-base-content placeholder:text-ink-subtle flex-1 border text-sm"
              id="compose-input"
              i18n-placeholder="@@chat.composePlaceholder"
              placeholder="Escribe un mensaje cifrado…"
              type="text"
              [formField]="composeForm.text"
            />
            <button
              class="btn btn-primary btn-sm min-h-10 rounded-full px-5 text-sm font-semibold"
              type="submit"
              [disabled]="!activeRoom()"
            >
              <span i18n="@@chat.sendButton">Enviar</span>
            </button>
          </form>
        </section>
      </main>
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
  protected readonly composeError = signal('');
  protected readonly composeModel = signal({ text: '' });
  protected readonly composeForm = form(this.composeModel, (path) => {
    required(path.text);
  });
  protected readonly createRoomError = signal('');
  protected readonly createRoomModel = signal({ memberName: '', name: '' });
  protected readonly createRoomForm = form(this.createRoomModel, (path) => {
    required(path.name);
    required(path.memberName);
  });
  protected readonly createRoomMutation = injectMutation(() => ({
    mutationFn: async (input: { memberName: string; name: string }) => {
      const target = await this.api.lookupUser(input.memberName.trim());
      return this.api.createRoom(input.name.trim(), [target.id]);
    },
    onSuccess: async (room: RoomSummary) => {
      await this.queryClient.invalidateQueries({ queryKey: ['rooms'] });
      this.selectedRoomId.set(room.id);
      this.socket.subscribeRoom(room.id);
      this.createRoomModel.set({ memberName: '', name: '' });
    },
  }));
  protected readonly crypto = inject(ChatCryptoService);
  protected readonly debouncedFilter = signal('');

  protected readonly decryptedById = signal<Readonly<Record<string, string>>>({});
  protected readonly filteredRooms = computed(() => {
    const term = this.debouncedFilter();
    const rooms = this.orderedRooms();
    if (!term) {
      return rooms;
    }
    return rooms.filter((r) => r.name.toLowerCase().includes(term));
  });
  protected readonly filterInput = signal('');

  protected readonly liveMessages = signal<readonly MessageView[]>([]);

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

  protected readonly scrollContainer = viewChild<ElementRef<HTMLDivElement>>('scrollContainer');

  protected readonly signingOut = signal(false);

  protected readonly socket = inject(MessagingSocketService);

  protected readonly virtualizer = injectVirtualizer(() => ({
    count: this.messages().length,
    estimateSize: () => 74,
    overscan: 6,
    scrollElement: this.scrollContainer(),
  }));

  private readonly api = inject(MessagingApiService);

  private readonly filterDebouncer = injectDebouncer(
    (value: string) => {
      this.debouncedFilter.set(value.trim().toLowerCase());
    },
    { wait: 200 },
  );

  private readonly queryClient = inject(QueryClient);

  private readonly router = inject(Router);

  constructor() {
    effect(() => {
      const incoming = this.socket.latestMessage();
      if (incoming) {
        this.liveMessages.update((list) => [...list, incoming]);
      }
    });

    effect(() => {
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

  protected onComposeSubmit(event: Event): void {
    event.preventDefault();
    this.composeError.set('');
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
      try {
        const payload = await this.crypto.encryptForRoom(room, user.id, text);
        this.socket.sendMessage(payload);
        this.composeModel.set({ text: '' });
      } catch {
        this.composeError.set('Could not encrypt or send message.');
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
        this.createRoomError.set('Could not create room. Check the username and try again.');
      }
    });
  }

  protected onFilterInput(event: Event): void {
    const { target } = event;
    if (target instanceof HTMLInputElement) {
      this.filterInput.set(target.value);
      this.filterDebouncer.maybeExecute(target.value);
    }
  }

  protected onRoomDrop(event: CdkDragDrop<RoomSummary[]>): void {
    const current = this.orderedRooms().map((r) => r.id);
    moveItemInArray(current, event.previousIndex, event.currentIndex);
    this.roomOrder.set(current);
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
    this.selectedRoomId.set(roomId);
    this.socket.subscribeRoom(roomId);
  }

  private async bootstrap(): Promise<void> {
    const user = this.auth.currentUser() ?? (await this.auth.refresh());
    if (!user) {
      await this.router.navigateByUrl('/sign-in');
      return;
    }
    this.socket.connect();
    await this.crypto.ensureSession(user.id).catch(() => null);
  }

  private async decryptVisible(list: readonly MessageView[], selfId: number): Promise<void> {
    const existing = this.decryptedById();
    const pending = list.filter((m) => !(m.id in existing));
    if (pending.length === 0) {
      return;
    }
    const entries = await Promise.all(
      pending.map(async (msg) => {
        const text = await this.crypto.decryptMessage(msg, selfId).catch(() => null);
        return [msg.id, text] as const;
      }),
    );
    const updates: Record<string, string> = {};
    for (const [id, text] of entries) {
      if (text !== null) {
        updates[id] = text;
      }
    }
    if (Object.keys(updates).length > 0) {
      this.decryptedById.update((prev) => ({ ...prev, ...updates }));
    }
  }
}
