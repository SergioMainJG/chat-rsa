import { NgOptimizedImage } from '@angular/common';
import { Component, computed, inject, input, LOCALE_ID } from '@angular/core';
import { RouterLink } from '@angular/router';

@Component({
  imports: [NgOptimizedImage, RouterLink],
  selector: 'app-public-header',
  template: `
    <a class="skip-link" fragment="main" i18n="@@a11y.skipToContent" routerLink="./"
      >Saltar al contenido</a
    >
    <header class="border-field-line bg-base-100/95 sticky top-0 z-40 border-b backdrop-blur-xs">
      <div class="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
        <a
          class="text-base-content inline-flex min-h-11 items-center gap-2.5 text-lg font-semibold tracking-tight no-underline"
          routerLink="/"
        >
          <img
            alt=""
            class="size-8 rounded-lg"
            height="32"
            ngSrc="assets/isotipo-96.webp"
            priority
            width="32"
          />
          <span>Komwasai</span>
        </a>

        <nav
          aria-label="Cuenta"
          class="flex items-center gap-2 sm:gap-4"
          i18n-aria-label="@@nav.accountAria"
        >
          <a
            class="text-ink-muted hover:text-base-content inline-flex min-h-11 items-center px-2 text-sm font-medium underline-offset-4 transition-colors hover:underline"
            data-lang-switch
            [attr.hreflang]="otherLocale()"
            [attr.lang]="otherLocale()"
            [href]="switchHref()"
          >
            {{ otherLocaleLabel() }}
          </a>
          <a
            class="text-ink-muted hover:text-base-content inline-flex min-h-11 items-center px-2 text-sm font-medium underline-offset-4 transition-colors hover:underline"
            i18n="@@nav.signIn"
            routerLink="/sign-in"
          >
            Entrar
          </a>
          @if (showSignUp()) {
            <a
              class="btn btn-neutral btn-sm min-h-11 rounded-full px-4 text-sm font-semibold"
              i18n="@@nav.signUp"
              routerLink="/sign-up"
            >
              Crear cuenta
            </a>
          }
        </nav>
      </div>
    </header>
  `,
})
export class PublicHeader {
  private readonly locale = inject(LOCALE_ID);

  /**
   * Unprefixed route path used to switch locales via the server 302 redirect (e.g. `/` or
   * `/privacy`).
   */
  readonly pagePath = input<string>('/');
  readonly showSignUp = input<boolean>(true);

  protected readonly isEnglish = computed(() => this.locale.toLowerCase().startsWith('en'));
  protected readonly otherLocale = computed(() => (this.isEnglish() ? 'es' : 'en'));
  protected readonly otherLocaleLabel = computed(() => (this.isEnglish() ? 'Español' : 'English'));
  protected readonly switchHref = computed(() => `${this.pagePath()}?lang=${this.otherLocale()}`);
}
