import { Component, inject, type OnInit, signal } from '@angular/core';
import { Router } from '@angular/router';

import { AuthService } from '../../auth/auth.service';
import { PublicHeader } from '../../shared/public-header';

@Component({
  imports: [PublicHeader],
  selector: 'app-chat-placeholder-page',
  template: `
    <div class="bg-base-100 text-base-content flex min-h-dvh flex-col">
      <app-public-header pagePath="/chat" [showSignUp]="false" />

      <main
        class="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-6 px-4 py-12"
        id="main"
        tabindex="-1"
      >
        <div class="card border-field-line bg-base-300/60 border p-8">
          <h1 class="text-base-content text-2xl font-bold tracking-tight" i18n="@@chat.shellTitle">
            Sesión activa en Komwasai
          </h1>
          @if (auth.currentUser(); as user) {
            <p class="text-ink-muted mt-2 text-sm">
              <span i18n="@@chat.signedInAs">Conectado como</span>
              <strong class="text-base-content ms-1">{{ user.name }}</strong
              >.
            </p>
          } @else {
            <p class="text-ink-muted mt-2 text-sm" i18n="@@chat.loadingSession">
              Verificando tu sesión…
            </p>
          }

          <div class="mt-6">
            <button
              class="btn btn-neutral min-h-11 rounded-full px-6 text-sm font-semibold"
              type="button"
              [disabled]="signingOut()"
              (click)="onSignOut()"
            >
              <span i18n="@@auth.signOut">Cerrar sesión</span>
            </button>
          </div>
        </div>
      </main>
    </div>
  `,
})
export class ChatPlaceholderPage implements OnInit {
  protected readonly auth = inject(AuthService);
  protected readonly signingOut = signal(false);
  private readonly router = inject(Router);

  ngOnInit(): void {
    if (!this.auth.currentUser()) {
      void this.loadSession();
    }
  }

  protected async onSignOut(): Promise<void> {
    this.signingOut.set(true);
    try {
      await this.auth.signOut();
      await this.router.navigateByUrl('/sign-in');
    } finally {
      this.signingOut.set(false);
    }
  }

  private async loadSession(): Promise<void> {
    const user = await this.auth.refresh();
    if (!user) {
      await this.router.navigateByUrl('/sign-in');
    }
  }
}
