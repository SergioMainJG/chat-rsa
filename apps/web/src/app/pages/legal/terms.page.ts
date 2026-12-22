import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

import { PublicFooter } from '../../shared/public-footer';
import { PublicHeader } from '../../shared/public-header';

@Component({
  imports: [PublicFooter, PublicHeader, RouterLink],
  selector: 'app-terms-page',
  template: `
    <div class="page">
      <app-public-header pagePath="/terms" [showSignUp]="false" />

      <main class="legal shell" id="main" tabindex="-1">
        <header class="legal-header">
          <h1 i18n="@@terms.h1" id="legal-title">Términos y Condiciones</h1>
          <p class="legal-updated" data-terms-version="2026-12-18" i18n="@@terms.updated">
            Última actualización: 18 de diciembre de 2026.
          </p>
          <p class="legal-lead">
            <span i18n="@@terms.leadA">
              Estos términos regulan el uso de Komwasai, el servicio de mensajería cifrada de
              extremo a extremo que opera Sergio Elias Arce Roldan en
            </span>
            <code class="ms-1">komwasai.sergio-arce.me</code>.
            <span i18n="@@terms.leadB">Al crear una cuenta o usar el servicio los aceptas.</span>
          </p>
        </header>

        <nav aria-labelledby="toc-title" class="legal-toc">
          <h2 i18n="@@legal.tocTitle" id="toc-title">Contenido</h2>
          <ol>
            <li>
              <a fragment="account" i18n="@@terms.toc1" routerLink="./">Tu cuenta</a>
            </li>
            <li>
              <a fragment="encryption" i18n="@@terms.toc2" routerLink="./"
                >Cifrado y claves en tu dispositivo</a
              >
            </li>
            <li>
              <a fragment="acceptable-use" i18n="@@terms.toc3" routerLink="./">Uso aceptable</a>
            </li>
            <li>
              <a fragment="liability" i18n="@@terms.toc4" routerLink="./"
                >Disponibilidad y responsabilidad</a
              >
            </li>
            <li>
              <a fragment="intellectual-property" i18n="@@terms.toc5" routerLink="./"
                >Propiedad intelectual</a
              >
            </li>
            <li>
              <a fragment="termination" i18n="@@terms.toc6" routerLink="./"
                >Suspensión y cancelación</a
              >
            </li>
            <li>
              <a fragment="changes" i18n="@@terms.toc7" routerLink="./"
                >Cambios y legislación aplicable</a
              >
            </li>
          </ol>
        </nav>

        <section aria-labelledby="account-title" class="legal-section" id="account">
          <h2 i18n="@@terms.s1Title" id="account-title">1. Tu cuenta</h2>
          <p>
            <span i18n="@@terms.s1Body">
              Si eres menor de edad, usa Komwasai con el consentimiento de tu madre, padre o tutor.
              Eres responsable de mantener segura tu contraseña y de lo que ocurra con tu cuenta. El
              tratamiento de tus datos se rige por el
            </span>
            <a class="ms-1" i18n="@@legal.privacyTitle" routerLink="/privacy">Aviso de Privacidad</a
            >.
          </p>
        </section>

        <section aria-labelledby="encryption-title" class="legal-section" id="encryption">
          <h2 i18n="@@terms.s2Title" id="encryption-title">
            2. Cifrado y claves en tu dispositivo
          </h2>
          <p i18n="@@terms.s2P1">
            Komwasai cifra tus mensajes en tu navegador antes de enviarlos. Tus claves privadas se
            crean en tu dispositivo, no se pueden exportar y se guardan solo en el almacenamiento
            local de tu navegador (IndexedDB). Nuestro servidor guarda únicamente texto cifrado que
            no puede leer.
          </p>
          <p>
            <strong class="me-1" i18n="@@terms.s2P2Lead">
              Por eso no podemos recuperar tus claves ni tu historial.
            </strong>
            <span i18n="@@terms.s2P2Rest">
              Si pierdes tu dispositivo, borras los datos del navegador o usas otro navegador, no
              podrás descifrar los mensajes anteriores. Tu cuenta seguirá existiendo, pero el
              historial cifrado no se puede restaurar.
            </span>
          </p>
        </section>

        <section aria-labelledby="acceptable-use-title" class="legal-section" id="acceptable-use">
          <h2 i18n="@@terms.s3Title" id="acceptable-use-title">3. Uso aceptable</h2>
          <p i18n="@@terms.s3Intro">Al usar Komwasai te comprometes a no:</p>
          <ul>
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
          <p>
            <span i18n="@@terms.s3Report">Si encuentras una vulnerabilidad, repórtala a</span>
            <a class="ms-1" href="mailto:privacy@komwasai.sergio-arce.me"
              >privacy@komwasai.sergio-arce.me</a
            >.
          </p>
        </section>

        <section aria-labelledby="liability-title" class="legal-section" id="liability">
          <h2 i18n="@@terms.s4Title" id="liability-title">4. Disponibilidad y responsabilidad</h2>
          <p i18n="@@terms.s4P1">
            Komwasai se ofrece gratuitamente, "tal cual" y según su disponibilidad, sin garantías de
            ningún tipo. Puede interrumpirse, cambiar o dejar de operar sin previo aviso, y no
            garantizamos que esté libre de errores ni que cada mensaje se entregue.
          </p>
          <p i18n="@@terms.s4P2">
            En la medida que permita la ley, no somos responsables de daños derivados de la
            interrupción del servicio, de la pérdida de claves o del historial cifrado, ni del
            contenido que intercambien los usuarios.
          </p>
        </section>

        <section
          aria-labelledby="intellectual-property-title"
          class="legal-section"
          id="intellectual-property"
        >
          <h2 i18n="@@terms.s5Title" id="intellectual-property-title">5. Propiedad intelectual</h2>
          <p i18n="@@terms.s5Body">
            El contenido de tus mensajes es tuyo; no adquirimos ningún derecho sobre él y no podemos
            leerlo. El código fuente de Komwasai se publica bajo la licencia MIT. El nombre, el logo
            y la identidad visual de Komwasai no se licencian con el código.
          </p>
        </section>

        <section aria-labelledby="termination-title" class="legal-section" id="termination">
          <h2 i18n="@@terms.s6Title" id="termination-title">6. Suspensión y cancelación</h2>
          <p>
            <span i18n="@@terms.s6Body">
              Podemos suspender o cancelar cuentas que incumplan estos términos. Puedes dejar de
              usar el servicio en cualquier momento y pedir la cancelación de tu cuenta como indica
              el
            </span>
            <a class="ms-1" i18n="@@legal.privacyTitle" routerLink="/privacy">Aviso de Privacidad</a
            >.
          </p>
        </section>

        <section aria-labelledby="changes-title" class="legal-section" id="changes">
          <h2 i18n="@@terms.s7Title" id="changes-title">7. Cambios y legislación aplicable</h2>
          <p i18n="@@terms.s7P1">
            Si cambiamos estos términos, publicaremos la nueva versión en esta página con su fecha
            de última actualización. Seguir usando el servicio implica aceptarla.
          </p>
          <p i18n="@@terms.s7P2">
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
