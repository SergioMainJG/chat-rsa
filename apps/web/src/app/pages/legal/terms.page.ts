import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

import { PublicFooter } from '../../shared/public-footer';
import { PublicHeader } from '../../shared/public-header';

@Component({
  imports: [PublicFooter, PublicHeader, RouterLink],
  selector: 'app-terms-page',
  template: `
    <div class="bg-base-100 text-base-content flex min-h-dvh flex-col">
      <app-public-header pagePath="/terms" [showSignUp]="false" />

      <main
        class="mx-auto w-full max-w-3xl flex-1 space-y-10 px-4 py-12 sm:px-6"
        id="main"
        tabindex="-1"
      >
        <header class="space-y-3">
          <h1
            class="text-base-content text-3xl font-bold tracking-tight sm:text-4xl"
            i18n="@@terms.h1"
            id="legal-title"
          >
            Términos y Condiciones
          </h1>
          <p class="text-ink-subtle text-sm" data-terms-version="2026-12-18" i18n="@@terms.updated">
            Última actualización: 18 de diciembre de 2026.
          </p>
          <p class="text-ink-muted text-base leading-relaxed">
            <span i18n="@@terms.leadA">
              Estos términos regulan el uso de Komwasai, el servicio de mensajería cifrada de
              extremo a extremo que opera Sergio Elias Arce Roldan en
            </span>
            <code class="text-base-content mx-1 font-mono text-sm">komwasai.sergio-arce.me</code>.
            <span i18n="@@terms.leadB">Al crear una cuenta o usar el servicio los aceptas.</span>
          </p>
        </header>

        <nav aria-labelledby="toc-title" class="card border-field-line bg-base-300/50 border p-5">
          <h2
            class="text-base-content mb-3 text-base font-semibold"
            i18n="@@legal.tocTitle"
            id="toc-title"
          >
            Contenido
          </h2>
          <ol class="text-ink-muted list-decimal space-y-1.5 ps-5 text-sm">
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="account"
                i18n="@@terms.toc1"
                routerLink="./"
                >Tu cuenta</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="encryption"
                i18n="@@terms.toc2"
                routerLink="./"
                >Cifrado y claves en tu dispositivo</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="acceptable-use"
                i18n="@@terms.toc3"
                routerLink="./"
                >Uso aceptable</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="liability"
                i18n="@@terms.toc4"
                routerLink="./"
                >Disponibilidad y responsabilidad</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="intellectual-property"
                i18n="@@terms.toc5"
                routerLink="./"
                >Propiedad intelectual</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="termination"
                i18n="@@terms.toc6"
                routerLink="./"
                >Suspensión y cancelación</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="changes"
                i18n="@@terms.toc7"
                routerLink="./"
                >Cambios y legislación aplicable</a
              >
            </li>
          </ol>
        </nav>

        <section aria-labelledby="account-title" class="space-y-3" id="account">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@terms.s1Title"
            id="account-title"
          >
            1. Tu cuenta
          </h2>
          <p class="text-ink-muted leading-relaxed">
            <span i18n="@@terms.s1Body">
              Si eres menor de edad, usa Komwasai con el consentimiento de tu madre, padre o tutor.
              Eres responsable de mantener segura tu contraseña y de lo que ocurra con tu cuenta. El
              tratamiento de tus datos se rige por el
            </span>
            <a
              class="text-base-content ms-1 font-medium underline underline-offset-4"
              i18n="@@legal.privacyTitle"
              routerLink="/privacy"
              >Aviso de Privacidad</a
            >.
          </p>
        </section>

        <section aria-labelledby="encryption-title" class="space-y-3" id="encryption">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@terms.s2Title"
            id="encryption-title"
          >
            2. Cifrado y claves en tu dispositivo
          </h2>
          <p class="text-ink-muted leading-relaxed" i18n="@@terms.s2P1">
            Komwasai cifra tus mensajes en tu navegador antes de enviarlos. Tus claves privadas se
            crean en tu dispositivo, no se pueden exportar y se guardan solo en el almacenamiento
            local de tu navegador (IndexedDB). Nuestro servidor guarda únicamente texto cifrado que
            no puede leer.
          </p>
          <p class="text-ink-muted leading-relaxed">
            <strong class="text-base-content me-1" i18n="@@terms.s2P2Lead">
              Por eso no podemos recuperar tus claves ni tu historial.
            </strong>
            <span i18n="@@terms.s2P2Rest">
              Si pierdes tu dispositivo, borras los datos del navegador o usas otro navegador, no
              podrás descifrar los mensajes anteriores. Tu cuenta seguirá existiendo, pero el
              historial cifrado no se puede restaurar.
            </span>
          </p>
        </section>

        <section aria-labelledby="acceptable-use-title" class="space-y-3" id="acceptable-use">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@terms.s3Title"
            id="acceptable-use-title"
          >
            3. Uso aceptable
          </h2>
          <p class="text-ink-muted leading-relaxed" i18n="@@terms.s3Intro">
            Al usar Komwasai te comprometes a no:
          </p>
          <ul class="text-ink-muted list-disc space-y-2 ps-5 text-sm leading-relaxed">
            <li i18n="@@terms.s3Li1">Usarlo para actividades ilícitas o para facilitarlas.</li>
            <li i18n="@@terms.s3Li2">Acosar, amenazar o suplantar a otras personas.</li>
            <li i18n="@@terms.s3Li3">Enviar spam o mensajes masivos no solicitados.</li>
            <li i18n="@@terms.s3Li4">
              Abusar del servicio: saturarlo, evadir sus límites de tasa, automatizar cuentas o
              intentar acceder a cuentas o datos ajenos.
            </li>
            <li i18n="@@terms.s3Li5">
              Intentar vulnerar la seguridad del servicio fuera de un reporte responsable.
            </li>
          </ul>
          <p class="text-ink-muted leading-relaxed">
            <span i18n="@@terms.s3Report">Si encuentras una vulnerabilidad, repórtala a</span>
            <a
              class="text-base-content ms-1 font-medium underline underline-offset-4"
              href="mailto:privacy@komwasai.sergio-arce.me"
              >privacy@komwasai.sergio-arce.me</a
            >.
          </p>
        </section>

        <section aria-labelledby="liability-title" class="space-y-3" id="liability">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@terms.s4Title"
            id="liability-title"
          >
            4. Disponibilidad y responsabilidad
          </h2>
          <p class="text-ink-muted leading-relaxed" i18n="@@terms.s4P1">
            Komwasai se ofrece gratuitamente, "tal cual" y según su disponibilidad, sin garantías de
            ningún tipo. Puede interrumpirse, cambiar o dejar de operar sin previo aviso, y no
            garantizamos que esté libre de errores ni que cada mensaje se entregue.
          </p>
          <p class="text-ink-muted leading-relaxed" i18n="@@terms.s4P2">
            En la medida que permita la ley, no somos responsables de daños derivados de la
            interrupción del servicio, de la pérdida de claves o del historial cifrado, ni del
            contenido que intercambien los usuarios.
          </p>
        </section>

        <section
          aria-labelledby="intellectual-property-title"
          class="space-y-3"
          id="intellectual-property"
        >
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@terms.s5Title"
            id="intellectual-property-title"
          >
            5. Propiedad intelectual
          </h2>
          <p class="text-ink-muted leading-relaxed" i18n="@@terms.s5Body">
            El contenido de tus mensajes es tuyo; no adquirimos ningún derecho sobre él y no podemos
            leerlo. El código fuente de Komwasai se publica bajo la licencia MIT. El nombre, el logo
            y la identidad visual de Komwasai no se licencian con el código.
          </p>
        </section>

        <section aria-labelledby="termination-title" class="space-y-3" id="termination">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@terms.s6Title"
            id="termination-title"
          >
            6. Suspensión y cancelación
          </h2>
          <p class="text-ink-muted leading-relaxed">
            <span i18n="@@terms.s6Body">
              Podemos suspender o cancelar cuentas que incumplan estos términos. Puedes dejar de
              usar el servicio en cualquier momento y pedir la cancelación de tu cuenta como indica
              el
            </span>
            <a
              class="text-base-content ms-1 font-medium underline underline-offset-4"
              i18n="@@legal.privacyTitle"
              routerLink="/privacy"
              >Aviso de Privacidad</a
            >.
          </p>
        </section>

        <section aria-labelledby="changes-title" class="space-y-3" id="changes">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@terms.s7Title"
            id="changes-title"
          >
            7. Cambios y legislación aplicable
          </h2>
          <p class="text-ink-muted leading-relaxed" i18n="@@terms.s7P1">
            Si cambiamos estos términos, publicaremos la nueva versión en esta página con su fecha
            de última actualización. Seguir usando el servicio implica aceptarla.
          </p>
          <p class="text-ink-muted leading-relaxed" i18n="@@terms.s7P2">
            Estos términos se rigen por las leyes de México. Cualquier controversia se resolverá
            ante los tribunales competentes de la Ciudad de México.
          </p>
        </section>
      </main>

      <app-public-footer />
    </div>
  `,
})
export class TermsPage {}
