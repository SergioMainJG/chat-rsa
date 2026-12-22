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

/**
 * Home page (spec: docs/design/home-page.md). Markup mirrors the legacy
 * `src/frontend/index.es.html`; every style lives in the global `styles.css` (no component styles,
 * so no runtime `<style>`). The FAQ accordion is new (L12: "Original + conservar el FAQ").
 */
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
  template: `
    <div class="page">
      <app-public-header pagePath="/" [showSignUp]="true" />

      <main id="main" tabindex="-1">
        <section aria-labelledby="hero-title" class="hero shell">
          <div class="hero-copy">
            <h1 i18n="@@home.heroTitle" id="hero-title">
              Solo tú y tus contactos pueden leer tus mensajes.
            </h1>
            <p class="lead" i18n="@@home.heroLead">
              Komwasai cifra cada mensaje en tu dispositivo antes de enviarlo. Nuestro servidor solo
              guarda texto cifrado que no puede leer.
            </p>
            <div class="hero-actions">
              <a class="button-primary" i18n="@@nav.signUp" routerLink="/sign-up"> Crear cuenta </a>
              <p class="hero-signin">
                <span i18n="@@home.haveAccount">¿Ya tienes cuenta?</span>
                <a class="ms-1" i18n="@@nav.signIn" routerLink="/sign-in"> Entrar </a>
              </p>
            </div>
            <p class="hero-cipher-note" i18n="@@home.cipherNote">
              Cifrado de extremo a extremo con X25519, HKDF-SHA256 y AES-256-GCM.
            </p>
          </div>

          <figure class="journey">
            <ol class="journey-steps">
              <li class="journey-step">
                <p class="journey-place" i18n="@@home.journeyYourDevice">Tu dispositivo</p>
                <p class="bubble" i18n="@@home.journeySampleMessage">Hola, ¿nos vemos a las 8?</p>
              </li>
              <li class="journey-step">
                <p class="journey-place">
                  <span i18n="@@home.journeyOurServer">Nuestro servidor</span>
                  <span class="tag" i18n="@@home.journeyEncryptedTag">cifrado</span>
                </p>
                <p class="bubble bubble-cipher">
                  <code class="cipher-text">9fQ2mX7vR1tLc0ZpK3wq8YbN5hJe…kL0x</code>
                </p>
                <p class="journey-note" i18n="@@home.journeyServerNote">Solo ve esto.</p>
              </li>
              <li class="journey-step">
                <p class="journey-place" i18n="@@home.journeyContactDevice">
                  El dispositivo de tu contacto
                </p>
                <p class="bubble bubble-received" i18n="@@home.journeySampleMessage">
                  Hola, ¿nos vemos a las 8?
                </p>
              </li>
            </ol>
            <figcaption i18n="@@home.journeyCaption">
              Cómo viaja un mensaje: se cifra en tu dispositivo y solo se descifra en el de tu
              contacto.
            </figcaption>
          </figure>
        </section>

        <section aria-labelledby="visibility-title" class="visibility shell" id="server">
          <h2 i18n="@@home.visibilityTitle" id="visibility-title">Qué ve nuestro servidor</h2>
          <div class="visibility-lists">
            <div class="visibility-group">
              <h3 i18n="@@home.cannotSeeTitle">Lo que no puede ver</h3>
              <ul>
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
            <div class="visibility-group">
              <h3 i18n="@@home.doesSeeTitle">Lo que sí ve</h3>
              <ul>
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
        </section>

        <!-- Security FAQ (@angular/aria Accordion), kept by the owner (L12) in the legacy tokens. -->
        <section aria-labelledby="faq-title" class="faq shell">
          <h2 i18n="@@home.faqTitle" id="faq-title">Preguntas frecuentes sobre privacidad</h2>

          <div class="faq-list" ngAccordionGroup [multiExpandable]="false">
            <div class="faq-item">
              <h3>
                <button class="faq-trigger" ngAccordionTrigger type="button" [panel]="faqPanel1">
                  <span i18n="@@home.faq1Q">¿Cómo se cifran mis mensajes?</span>
                </button>
              </h3>
              <div #faqPanel1="ngAccordionPanel" class="faq-panel" ngAccordionPanel>
                <ng-template ngAccordionContent>
                  <p i18n="@@home.faq1A">
                    Cada mensaje se cifra directamente en tu navegador con X25519, HKDF-SHA256 y
                    AES-256-GCM antes de enviarse. Tus claves privadas no salen de tu dispositivo y
                    nuestro servidor solo almacena texto cifrado.
                  </p>
                </ng-template>
              </div>
            </div>

            <div class="faq-item">
              <h3>
                <button class="faq-trigger" ngAccordionTrigger type="button" [panel]="faqPanel2">
                  <span i18n="@@home.faq2Q"
                    >¿Qué pasa si pierdo mi dispositivo o borro los datos del navegador?</span
                  >
                </button>
              </h3>
              <div #faqPanel2="ngAccordionPanel" class="faq-panel" ngAccordionPanel>
                <ng-template ngAccordionContent>
                  <p i18n="@@home.faq2A">
                    Como tus claves privadas se guardan únicamente en el almacenamiento local de tu
                    navegador (IndexedDB) y no son exportables, no podemos recuperar tu historial
                    anterior. Tu cuenta seguirá existiendo para nuevas conversaciones.
                  </p>
                </ng-template>
              </div>
            </div>

            <div class="faq-item">
              <h3>
                <button class="faq-trigger" ngAccordionTrigger type="button" [panel]="faqPanel3">
                  <span i18n="@@home.faq3Q"
                    >¿Dónde consulto mis derechos ARCO y el uso de cookies?</span
                  >
                </button>
              </h3>
              <div #faqPanel3="ngAccordionPanel" class="faq-panel" ngAccordionPanel>
                <ng-template ngAccordionContent>
                  <p>
                    <span i18n="@@home.faq3A">
                      Solo usamos cookies estrictamente necesarias y no rastreamos tu actividad.
                      Consulta todos los detalles en nuestro
                    </span>
                    <a class="mx-1" i18n="@@legal.privacyTitle" routerLink="/privacy"
                      >Aviso de Privacidad</a
                    >
                    <span i18n="@@home.faq3And">y en los</span>
                    <a class="ms-1" i18n="@@legal.termsTitle" routerLink="/terms"
                      >Términos y Condiciones</a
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
