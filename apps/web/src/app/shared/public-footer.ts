import { NgOptimizedImage } from '@angular/common';
import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

@Component({
  imports: [NgOptimizedImage, RouterLink],
  selector: 'app-public-footer',
  template: `
    <footer class="border-field-line bg-base-200/70 border-t">
      <div
        class="mx-auto grid max-w-6xl grid-cols-1 gap-10 px-4 py-12 sm:grid-cols-2 sm:px-6 lg:grid-cols-4"
      >
        <div class="space-y-3">
          <a
            class="text-base-content inline-flex min-h-11 items-center gap-2.5 text-lg font-semibold tracking-tight no-underline"
            routerLink="/"
          >
            <img
              alt=""
              class="size-8 rounded-lg"
              height="32"
              ngSrc="assets/isotipo-96.webp"
              width="32"
            />
            <span>Komwasai</span>
          </a>
          <p class="text-ink-subtle text-sm" i18n="@@footer.tagline">
            Mensajería cifrada de extremo a extremo.
          </p>
        </div>

        <nav aria-labelledby="footer-product" class="space-y-3">
          <h2
            class="text-base-content text-sm font-semibold tracking-wide"
            id="footer-product"
            i18n="@@footer.product"
          >
            Producto
          </h2>
          <ul class="text-ink-muted space-y-2 text-sm">
            <li>
              <a
                class="hover:text-base-content inline-flex min-h-10 items-center underline-offset-4 hover:underline"
                i18n="@@nav.signUp"
                routerLink="/sign-up"
              >
                Crear cuenta
              </a>
            </li>
            <li>
              <a
                class="hover:text-base-content inline-flex min-h-10 items-center underline-offset-4 hover:underline"
                i18n="@@nav.signIn"
                routerLink="/sign-in"
              >
                Entrar
              </a>
            </li>
          </ul>
        </nav>

        <nav aria-labelledby="footer-security" class="space-y-3">
          <h2
            class="text-base-content text-sm font-semibold tracking-wide"
            id="footer-security"
            i18n="@@footer.security"
          >
            Seguridad
          </h2>
          <ul class="text-ink-muted space-y-2 text-sm">
            <li>
              <a
                class="hover:text-base-content inline-flex min-h-10 items-center underline-offset-4 hover:underline"
                fragment="server"
                i18n="@@home.visibilityTitle"
                routerLink="/"
              >
                Qué ve nuestro servidor
              </a>
            </li>
          </ul>
        </nav>

        <nav aria-labelledby="footer-legal" class="space-y-3">
          <h2
            class="text-base-content text-sm font-semibold tracking-wide"
            id="footer-legal"
            i18n="@@footer.legal"
          >
            Legal
          </h2>
          <ul class="text-ink-muted space-y-2 text-sm">
            <li>
              <a
                class="hover:text-base-content inline-flex min-h-10 items-center underline-offset-4 hover:underline"
                i18n="@@legal.privacyTitle"
                routerLink="/privacy"
              >
                Aviso de Privacidad
              </a>
            </li>
            <li>
              <a
                class="hover:text-base-content inline-flex min-h-10 items-center underline-offset-4 hover:underline"
                i18n="@@legal.termsTitle"
                routerLink="/terms"
              >
                Términos y Condiciones
              </a>
            </li>
          </ul>
        </nav>
      </div>
    </footer>
  `,
})
export class PublicFooter {}
