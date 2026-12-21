import {
  AccordionContent,
  AccordionGroup,
  AccordionPanel,
  AccordionTrigger,
} from '@angular/aria/accordion';
import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

import { PublicFooter } from '../../shared/public-footer';
import { PublicHeader } from '../../shared/public-header';

@Component({
  imports: [
    AccordionContent,
    AccordionGroup,
    AccordionPanel,
    AccordionTrigger,
    PublicFooter,
    PublicHeader,
    RouterLink,
  ],
  selector: 'app-home-page',
  styles: [
    `
      .faq-trigger[aria-expanded='true'] .faq-chevron {
        transform: rotate(180deg);
      }
    `,
  ],
  template: `
    <div class="bg-base-100 text-base-content flex min-h-dvh flex-col">
      <app-public-header pagePath="/" [showSignUp]="true" />

      <main class="flex-1" id="main" tabindex="-1">
        <!-- Hero -->
        <section
          aria-labelledby="hero-title"
          class="mx-auto grid max-w-6xl grid-cols-1 items-center gap-12 px-4 py-14 sm:px-6 lg:grid-cols-[6fr_5fr] lg:py-20"
        >
          <div class="space-y-6">
            <h1
              class="text-base-content text-4xl leading-tight font-bold tracking-tight sm:text-5xl"
              i18n="@@home.heroTitle"
              id="hero-title"
            >
              Solo tú y tus contactos pueden leer tus mensajes.
            </h1>

            <p class="text-ink-muted max-w-xl text-lg leading-relaxed" i18n="@@home.heroLead">
              Komwasai cifra cada mensaje en tu dispositivo antes de enviarlo. Nuestro servidor solo
              guarda texto cifrado que no puede leer.
            </p>

            <div class="flex flex-wrap items-center gap-5 pt-2">
              <a
                class="btn btn-neutral min-h-12 rounded-full px-7 text-base font-semibold"
                i18n="@@nav.signUp"
                routerLink="/sign-up"
              >
                Crear cuenta
              </a>
              <p class="text-ink-muted text-sm">
                <span i18n="@@home.haveAccount">¿Ya tienes cuenta?</span>
                <a
                  class="text-base-content ms-1.5 inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
                  i18n="@@nav.signIn"
                  routerLink="/sign-in"
                >
                  Entrar
                </a>
              </p>
            </div>

            <p class="text-ink-subtle text-sm" i18n="@@home.cipherNote">
              Cifrado de extremo a extremo con X25519, HKDF-SHA256 y AES-256-GCM.
            </p>
          </div>

          <figure
            class="card border-surface-line bg-neutral text-neutral-content border p-6 shadow-lg sm:p-7"
          >
            <ol class="space-y-4">
              <li class="space-y-1.5">
                <p
                  class="text-on-surface-muted text-xs font-semibold tracking-wide uppercase"
                  i18n="@@home.journeyYourDevice"
                >
                  Tu dispositivo
                </p>
                <p
                  class="bg-accent text-base-content inline-block rounded-2xl px-4 py-2.5 text-sm font-medium"
                  i18n="@@home.journeySampleMessage"
                >
                  Hola, ¿nos vemos a las 8?
                </p>
              </li>

              <li class="border-surface-line bg-surface-soft space-y-1.5 rounded-xl border p-4">
                <p
                  class="text-on-surface-muted flex items-center gap-2 text-xs font-semibold tracking-wide uppercase"
                >
                  <span i18n="@@home.journeyOurServer">Nuestro servidor</span>
                  <span
                    class="bg-base-100 text-base-content rounded-full px-2.5 py-0.5 text-[11px] font-semibold tracking-normal normal-case"
                    i18n="@@home.journeyEncryptedTag"
                  >
                    cifrado
                  </span>
                </p>
                <p
                  class="bg-neutral text-on-surface overflow-x-auto rounded-lg px-3 py-2 font-mono text-xs"
                >
                  <code>9fQ2mX7vR1tLc0ZpK3wq8YbN5hJe…kL0x</code>
                </p>
                <p
                  class="text-on-surface-muted text-xs font-medium"
                  i18n="@@home.journeyServerNote"
                >
                  Solo ve esto.
                </p>
              </li>

              <li class="space-y-1.5">
                <p
                  class="text-on-surface-muted text-xs font-semibold tracking-wide uppercase"
                  i18n="@@home.journeyContactDevice"
                >
                  El dispositivo de tu contacto
                </p>
                <p
                  class="border-surface-line bg-surface-soft text-on-surface inline-block rounded-2xl border px-4 py-2.5 text-sm font-medium"
                  i18n="@@home.journeySampleMessage"
                >
                  Hola, ¿nos vemos a las 8?
                </p>
              </li>
            </ol>

            <figcaption
              class="border-surface-line text-on-surface-muted mt-5 border-t pt-4 text-xs leading-relaxed"
              i18n="@@home.journeyCaption"
            >
              Cómo viaja un mensaje: se cifra en tu dispositivo y solo se descifra en el de tu
              contacto.
            </figcaption>
          </figure>
        </section>

        <!-- What our server sees -->
        <section
          aria-labelledby="visibility-title"
          class="border-field-line bg-base-200/40 border-t py-14 lg:py-20"
          id="server"
        >
          <div class="mx-auto max-w-6xl space-y-8 px-4 sm:px-6">
            <h2
              class="text-base-content text-2xl font-bold tracking-tight sm:text-3xl"
              i18n="@@home.visibilityTitle"
              id="visibility-title"
            >
              Qué ve nuestro servidor
            </h2>

            <div class="grid grid-cols-1 gap-6 md:grid-cols-2">
              <div class="card border-field-line bg-base-300/60 border p-6">
                <h3
                  class="text-base-content mb-4 text-lg font-semibold"
                  i18n="@@home.cannotSeeTitle"
                >
                  Lo que no puede ver
                </h3>
                <ul class="text-ink-muted list-disc space-y-2.5 ps-5 text-sm leading-relaxed">
                  <li i18n="@@home.cannotSee1">
                    El contenido de tus mensajes: solo guarda el texto cifrado.
                  </li>
                  <li i18n="@@home.cannotSee2">
                    Tus claves privadas: nunca salen de tu dispositivo.
                  </li>
                  <li i18n="@@home.cannotSee3">
                    Lo que buscas: la búsqueda se hace en tu dispositivo.
                  </li>
                </ul>
              </div>

              <div class="card border-field-line bg-base-300/60 border p-6">
                <h3 class="text-base-content mb-4 text-lg font-semibold" i18n="@@home.doesSeeTitle">
                  Lo que sí ve
                </h3>
                <ul class="text-ink-muted list-disc space-y-2.5 ps-5 text-sm leading-relaxed">
                  <li i18n="@@home.doesSee1">Tu nombre de usuario y quién está en cada sala.</li>
                  <li i18n="@@home.doesSee2">Los nombres de las salas.</li>
                  <li i18n="@@home.doesSee3">
                    Cuándo se envía cada mensaje y hasta dónde lo leyó cada miembro.
                  </li>
                  <li i18n="@@home.doesSee4">Tus claves públicas.</li>
                  <li i18n="@@home.doesSee5">
                    Tu dirección IP mientras usas el servicio, para limitar abusos.
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </section>

        <!-- Security FAQ with @angular/aria Accordion -->
        <section
          aria-labelledby="faq-title"
          class="mx-auto max-w-6xl space-y-6 px-4 py-14 sm:px-6 lg:py-20"
        >
          <h2
            class="text-base-content text-2xl font-bold tracking-tight sm:text-3xl"
            i18n="@@home.faqTitle"
            id="faq-title"
          >
            Preguntas frecuentes sobre privacidad
          </h2>

          <div
            class="divide-field-line border-field-line bg-base-300/40 divide-y overflow-hidden rounded-2xl border"
            ngAccordionGroup
            [multiExpandable]="false"
          >
            <div>
              <h3>
                <button
                  class="faq-trigger text-base-content hover:bg-base-300/80 flex min-h-14 w-full items-center justify-between gap-4 px-5 py-4 text-left text-base font-semibold transition-colors"
                  ngAccordionTrigger
                  type="button"
                  [panel]="faqPanel1"
                >
                  <span i18n="@@home.faq1Q">¿Cómo se cifran mis mensajes?</span>
                  <span
                    aria-hidden="true"
                    class="faq-chevron text-ink-subtle transition-transform duration-200"
                  >
                    ▾
                  </span>
                </button>
              </h3>
              <div #faqPanel1="ngAccordionPanel" ngAccordionPanel>
                <ng-template ngAccordionContent>
                  <p class="text-ink-muted px-5 pb-5 text-sm leading-relaxed" i18n="@@home.faq1A">
                    Cada mensaje se cifra directamente en tu navegador con X25519, HKDF-SHA256 y
                    AES-256-GCM antes de enviarse. Tus claves privadas no salen de tu dispositivo y
                    nuestro servidor solo almacena texto cifrado.
                  </p>
                </ng-template>
              </div>
            </div>

            <div>
              <h3>
                <button
                  class="faq-trigger text-base-content hover:bg-base-300/80 flex min-h-14 w-full items-center justify-between gap-4 px-5 py-4 text-left text-base font-semibold transition-colors"
                  ngAccordionTrigger
                  type="button"
                  [panel]="faqPanel2"
                >
                  <span i18n="@@home.faq2Q"
                    >¿Qué pasa si pierdo mi dispositivo o borro los datos del navegador?</span
                  >
                  <span
                    aria-hidden="true"
                    class="faq-chevron text-ink-subtle transition-transform duration-200"
                  >
                    ▾
                  </span>
                </button>
              </h3>
              <div #faqPanel2="ngAccordionPanel" ngAccordionPanel>
                <ng-template ngAccordionContent>
                  <p class="text-ink-muted px-5 pb-5 text-sm leading-relaxed" i18n="@@home.faq2A">
                    Como tus claves privadas se guardan únicamente en el almacenamiento local de tu
                    navegador (IndexedDB) y no son exportables, no podemos recuperar tu historial
                    anterior. Tu cuenta seguirá existiendo para nuevas conversaciones.
                  </p>
                </ng-template>
              </div>
            </div>

            <div>
              <h3>
                <button
                  class="faq-trigger text-base-content hover:bg-base-300/80 flex min-h-14 w-full items-center justify-between gap-4 px-5 py-4 text-left text-base font-semibold transition-colors"
                  ngAccordionTrigger
                  type="button"
                  [panel]="faqPanel3"
                >
                  <span i18n="@@home.faq3Q"
                    >¿Dónde consulto mis derechos ARCO y el uso de cookies?</span
                  >
                  <span
                    aria-hidden="true"
                    class="faq-chevron text-ink-subtle transition-transform duration-200"
                  >
                    ▾
                  </span>
                </button>
              </h3>
              <div #faqPanel3="ngAccordionPanel" ngAccordionPanel>
                <ng-template ngAccordionContent>
                  <p class="text-ink-muted px-5 pb-5 text-sm leading-relaxed">
                    <span i18n="@@home.faq3A">
                      Solo usamos cookies estrictamente necesarias y no rastreamos tu actividad.
                      Consulta todos los detalles en nuestro
                    </span>
                    <a
                      class="text-base-content ms-1 font-medium underline underline-offset-4"
                      i18n="@@legal.privacyTitle"
                      routerLink="/privacy"
                    >
                      Aviso de Privacidad
                    </a>
                    <span i18n="@@home.faq3And">y en los</span>
                    <a
                      class="text-base-content ms-1 font-medium underline underline-offset-4"
                      i18n="@@legal.termsTitle"
                      routerLink="/terms"
                    >
                      Términos y Condiciones </a
                    >.
                  </p>
                </ng-template>
              </div>
            </div>
          </div>
        </section>
      </main>

      <app-public-footer />
    </div>
  `,
})
export class HomePage {}
