import { NgOptimizedImage } from '@angular/common';
import { Component, computed, inject, input, LOCALE_ID } from '@angular/core';
import { RouterLink } from '@angular/router';

/**
 * Site header (legacy `.site-header`): the brand, which morphs between pages, and the account
 * links.
 */
@Component({
  imports: [NgOptimizedImage, RouterLink],
  selector: 'app-public-header',
  template: `
    <a class="skip-link" fragment="main" i18n="@@a11y.skipToContent" routerLink="./"
      >Saltar al contenido</a
    >
    <header class="site-header">
      <div class="shell site-header-inner">
        <a class="brand" routerLink="/">
          <img
            alt=""
            class="brand-mark"
            height="32"
            ngSrc="assets/isotipo-96.webp"
            priority
            width="32"
          />
          <span class="brand-name">Komwasai</span>
        </a>

        <nav aria-label="Cuenta" class="header-nav" i18n-aria-label="@@nav.accountAria">
          <a
            class="link-quiet"
            data-lang-switch
            [attr.hreflang]="otherLocale()"
            [attr.lang]="otherLocale()"
            [href]="switchHref()"
          >
            {{ otherLocaleLabel() }}
          </a>
          @if (showSignIn()) {
            <a class="link-quiet" i18n="@@nav.signIn" routerLink="/sign-in"> Entrar </a>
          }
          @if (showSignUp()) {
            <a class="button-pill" i18n="@@nav.signUp" routerLink="/sign-up"> Crear cuenta </a>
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
  /** The sign-in page omits its own link, like the legacy header. */
  readonly showSignIn = input<boolean>(true);
  readonly showSignUp = input<boolean>(true);

  protected readonly isEnglish = computed(() => this.locale.toLowerCase().startsWith('en'));
  protected readonly otherLocale = computed(() => (this.isEnglish() ? 'es' : 'en'));
  protected readonly otherLocaleLabel = computed(() => (this.isEnglish() ? 'Español' : 'English'));
  protected readonly switchHref = computed(() => `${this.pagePath()}?lang=${this.otherLocale()}`);
}
