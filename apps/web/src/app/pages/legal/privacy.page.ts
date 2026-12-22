import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

import { PublicFooter } from '../../shared/public-footer';
import { PublicHeader } from '../../shared/public-header';

@Component({
  imports: [PublicFooter, PublicHeader, RouterLink],
  selector: 'app-privacy-page',
  template: `
    <div class="bg-base-100 text-base-content flex min-h-dvh flex-col">
      <app-public-header pagePath="/privacy" [showSignUp]="false" />

      <main
        class="mx-auto w-full max-w-3xl flex-1 space-y-10 px-4 py-12 sm:px-6"
        id="main"
        tabindex="-1"
      >
        <header class="space-y-3">
          <h1
            class="text-base-content text-3xl font-bold tracking-tight sm:text-4xl"
            i18n="@@privacy.h1"
            id="legal-title"
          >
            Aviso de Privacidad Integral
          </h1>
          <p class="text-ink-subtle text-sm" i18n="@@privacy.updated">
            Última actualización: 18 de diciembre de 2026.
          </p>
          <p class="text-ink-muted text-base leading-relaxed" i18n="@@privacy.lead">
            Este aviso explica qué datos personales trata Komwasai, para qué y cómo puedes ejercer
            tus derechos, conforme a la Ley Federal de Protección de Datos Personales en Posesión de
            los Particulares.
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
                fragment="responsible"
                i18n="@@privacy.toc1"
                routerLink="./"
                >Responsable</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="data"
                i18n="@@privacy.toc2"
                routerLink="./"
                >Datos personales que tratamos</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="purposes"
                i18n="@@privacy.toc3"
                routerLink="./"
                >Finalidades</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="processors"
                i18n="@@privacy.toc4"
                routerLink="./"
                >Encargados y transferencias</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="limit"
                i18n="@@privacy.toc5"
                routerLink="./"
                >Cómo limitar el uso o la divulgación</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="arco"
                i18n="@@privacy.toc6"
                routerLink="./"
                >Derechos ARCO y revocación del consentimiento</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="cookies"
                i18n="@@privacy.toc7"
                routerLink="./"
                >Cookies y almacenamiento local</a
              >
            </li>
            <li>
              <a
                class="hover:text-base-content underline-offset-4 hover:underline"
                fragment="changes"
                i18n="@@privacy.toc8"
                routerLink="./"
                >Cambios a este aviso</a
              >
            </li>
          </ol>
        </nav>

        <section aria-labelledby="responsible-title" class="space-y-3" id="responsible">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@privacy.s1Title"
            id="responsible-title"
          >
            1. Responsable
          </h2>
          <p class="text-ink-muted leading-relaxed">
            <span i18n="@@privacy.s1P1a"
              >El responsable del tratamiento de tus datos personales es</span
            >
            <strong class="text-base-content mx-1">Sergio Elias Arce Roldan</strong>,
            <span i18n="@@privacy.s1P1b">con domicilio en</span>
            <strong class="text-base-content mx-1" i18n="@@privacy.s1Address"
              >Boleo 50, Felipe Pescador, Cuauhtémoc, Ciudad de México, México</strong
            >,
            <span i18n="@@privacy.s1P1c">quien opera el servicio Komwasai en</span>
            <code class="text-base-content ms-1 font-mono text-sm">komwasai.sergio-arce.me</code>.
          </p>
          <p class="text-ink-muted leading-relaxed">
            <span i18n="@@privacy.s1P2"
              >Para cualquier asunto sobre tus datos personales escribe a</span
            >
            <a
              class="text-base-content ms-1 font-medium underline underline-offset-4"
              href="mailto:privacy@komwasai.sergio-arce.me"
              >privacy@komwasai.sergio-arce.me</a
            >.
          </p>
        </section>

        <section aria-labelledby="data-title" class="space-y-3" id="data">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@privacy.s2Title"
            id="data-title"
          >
            2. Datos personales que tratamos
          </h2>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s2Intro">
            Komwasai cifra tus mensajes de extremo a extremo en tu dispositivo. Nuestro servidor no
            puede leer el contenido de tus mensajes ni conoce tus claves privadas. Aun así, para que
            el servicio funcione tratamos estos datos:
          </p>
          <ul class="text-ink-muted list-disc space-y-2 ps-5 text-sm leading-relaxed">
            <li i18n="@@privacy.s2Li1">
              Datos de cuenta: tu nombre de usuario y tu contraseña, que guardamos solo como un hash
              argon2id (nunca en texto claro), y la versión de los Términos y Condiciones que
              aceptaste al registrarte y cuándo la aceptaste.
            </li>
            <li i18n="@@privacy.s2Li2">
              Claves públicas: la clave pública de identidad de tu dispositivo, que tus contactos
              usan para cifrar mensajes para ti.
            </li>
            <li i18n="@@privacy.s2Li3">
              Salas: el nombre de cada sala, quién la creó, quiénes son sus miembros y cuándo se
              unieron.
            </li>
            <li i18n="@@privacy.s2Li4">
              Mensajes: el texto cifrado de cada mensaje y sus metadatos: identificador, sala,
              remitente, fecha y hora de envío y datos técnicos del cifrado. También guardamos las
              claves de sala cifradas para cada destinatario.
            </li>
            <li i18n="@@privacy.s2Li5">
              Recibos: hasta qué mensaje recibió y leyó cada miembro de una sala. Los avisos de
              escritura y de presencia se transmiten en tiempo real y no se guardan.
            </li>
            <li i18n="@@privacy.s2Li6">
              Datos técnicos: tu dirección IP y el identificador de tu sesión, usados para limitar
              abusos y revocar sesiones, y registros técnicos de errores (método y ruta de la
              petición y el error ocurrido), que no incluyen el contenido de tus mensajes.
            </li>
          </ul>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s2Outro">
            No te pedimos correo electrónico, teléfono, nombre real ni datos personales sensibles.
            Tus claves privadas, tus mensajes descifrados y el índice de búsqueda se quedan en el
            almacenamiento local (IndexedDB) de tu navegador y nunca nos llegan.
          </p>
        </section>

        <section aria-labelledby="purposes-title" class="space-y-3" id="purposes">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@privacy.s3Title"
            id="purposes-title"
          >
            3. Finalidades
          </h2>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s3Intro">
            Tratamos tus datos únicamente para estas finalidades, todas necesarias para prestarte el
            servicio:
          </p>
          <ol class="text-ink-muted list-decimal space-y-1.5 ps-5 text-sm leading-relaxed">
            <li i18n="@@privacy.s3Li1">Crear y administrar tu cuenta.</li>
            <li i18n="@@privacy.s3Li2">
              Autenticarte y mantener y cerrar tu sesión de forma segura.
            </li>
            <li i18n="@@privacy.s3Li3">
              Entregar tus mensajes cifrados y las claves que permiten descifrarlos.
            </li>
            <li i18n="@@privacy.s3Li4">Crear y administrar salas y su lista de miembros.</li>
            <li i18n="@@privacy.s3Li5">
              Mostrar los estados de entrega y lectura, los avisos de escritura y la presencia.
            </li>
            <li i18n="@@privacy.s3Li6">
              Proteger el servicio: limitar la tasa de peticiones, prevenir accesos no autorizados y
              revocar sesiones.
            </li>
            <li i18n="@@privacy.s3Li7">Detectar y corregir fallas técnicas del servicio.</li>
          </ol>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s3NoAds">
            No usamos tus datos para publicidad, mercadotecnia ni elaboración de perfiles, y no los
            vendemos.
          </p>
          <h3
            class="text-base-content pt-2 text-lg font-semibold"
            i18n="@@privacy.s3RetentionTitle"
          >
            Conservación
          </h3>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s3RetentionBody">
            Conservamos los datos de cuenta, salas y mensajes mientras tu cuenta exista. Las
            direcciones IP usadas para limitar abusos se guardan solo segundos o minutos; los
            identificadores de sesiones revocadas, durante la vigencia de la sesión; y los registros
            técnicos, durante el periodo de retención de nuestro proveedor de registros.
          </p>
        </section>

        <section aria-labelledby="processors-title" class="space-y-3" id="processors">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@privacy.s4Title"
            id="processors-title"
          >
            4. Encargados y transferencias
          </h2>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s4Intro">
            Para operar Komwasai usamos proveedores de servicios en la nube que tratan datos por
            nuestra cuenta, como encargados, solo para prestarnos su servicio:
          </p>
          <ul class="text-ink-muted list-disc space-y-2 ps-5 text-sm leading-relaxed">
            <li i18n="@@privacy.s4Li1">Render: alojamiento del servidor de la aplicación.</li>
            <li i18n="@@privacy.s4Li2">
              Neon: base de datos PostgreSQL con los datos descritos arriba.
            </li>
            <li i18n="@@privacy.s4Li3">
              Upstash: almacenamiento en caché (Valkey) para los límites de tasa y la revocación de
              sesiones.
            </li>
            <li i18n="@@privacy.s4Li4">
              NestJS Observe: observabilidad y almacenamiento de registros técnicos y trazas.
            </li>
          </ul>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s4Outro">
            Estos proveedores pueden alojar los datos fuera de México, por ejemplo en Estados
            Unidos. No transferimos tus datos personales a terceros, salvo cuando lo exija la ley o
            una autoridad competente en los casos que la ley permite sin tu consentimiento.
          </p>
        </section>

        <section aria-labelledby="limit-title" class="space-y-3" id="limit">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@privacy.s5Title"
            id="limit-title"
          >
            5. Cómo limitar el uso o la divulgación
          </h2>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s5Intro">
            Como solo tratamos tus datos para prestarte el servicio, no hay finalidades secundarias
            de las que tengas que darte de baja. Puedes limitar el uso de tus datos así:
          </p>
          <ul class="text-ink-muted list-disc space-y-2 ps-5 text-sm leading-relaxed">
            <li i18n="@@privacy.s5Li1">
              Salir de una sala, lo que deja de compartir contigo sus mensajes nuevos.
            </li>
            <li>
              <span i18n="@@privacy.s5Li2">Pedir la cancelación de tu cuenta escribiendo a</span>
              <a
                class="text-base-content ms-1 font-medium underline underline-offset-4"
                href="mailto:privacy@komwasai.sergio-arce.me"
                >privacy@komwasai.sergio-arce.me</a
              >.
            </li>
            <li i18n="@@privacy.s5Li3">
              Borrar los datos del sitio en tu navegador, lo que elimina tus claves privadas y tus
              mensajes descifrados de ese dispositivo.
            </li>
          </ul>
        </section>

        <section aria-labelledby="arco-title" class="space-y-3" id="arco">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@privacy.s6Title"
            id="arco-title"
          >
            6. Derechos ARCO y revocación del consentimiento
          </h2>
          <p class="text-ink-muted leading-relaxed">
            <span i18n="@@privacy.s6Intro">
              Tienes derecho a acceder a tus datos personales, rectificarlos, cancelarlos u oponerte
              a su tratamiento (derechos ARCO), así como a revocar tu consentimiento. Para
              ejercerlos, envía una solicitud gratuita a
            </span>
            <a
              class="text-base-content mx-1 font-medium underline underline-offset-4"
              href="mailto:privacy@komwasai.sergio-arce.me"
              >privacy@komwasai.sergio-arce.me</a
            >
            <span i18n="@@privacy.s6With">con:</span>
          </p>
          <ul class="text-ink-muted list-disc space-y-2 ps-5 text-sm leading-relaxed">
            <li i18n="@@privacy.s6Li1">
              Tu nombre de usuario en Komwasai y un medio para responderte.
            </li>
            <li i18n="@@privacy.s6Li2">
              Los datos que permitan acreditar tu identidad o la de tu representante y que eres
              titular de la cuenta.
            </li>
            <li i18n="@@privacy.s6Li3">
              El derecho que quieres ejercer y una descripción clara de los datos involucrados.
            </li>
          </ul>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s6Deadlines">
            Te responderemos en un plazo máximo de 20 días hábiles desde que recibamos tu solicitud.
            Si resulta procedente, la haremos efectiva dentro de los 15 días hábiles siguientes a
            nuestra respuesta.
          </p>
          <p class="text-ink-muted leading-relaxed">
            <span i18n="@@privacy.s6Authority">
              Si consideras que tu derecho a la protección de datos personales fue vulnerado, puedes
              acudir ante la autoridad garante, la
            </span>
            <a
              class="text-base-content ms-1 font-medium underline underline-offset-4"
              href="https://www.gob.mx/buengobierno"
              rel="noopener noreferrer"
              >Secretaría Anticorrupción y Buen Gobierno</a
            >.
          </p>
        </section>

        <section aria-labelledby="cookies-title" class="space-y-3" id="cookies">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@privacy.s7Title"
            id="cookies-title"
          >
            7. Cookies y almacenamiento local
          </h2>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s7Intro">
            Usamos solo las cookies estrictamente necesarias para el servicio:
          </p>
          <ul class="text-ink-muted list-disc space-y-2 ps-5 text-sm leading-relaxed">
            <li>
              <code class="text-base-content font-mono">chat_rsa_session</code>:
              <span i18n="@@privacy.s7Li1"
                >tu sesión iniciada. No es accesible desde JavaScript.</span
              >
            </li>
            <li>
              <code class="text-base-content font-mono">chat_rsa_session_hint</code>:
              <span i18n="@@privacy.s7Li2">cuándo vence tu sesión, para la navegación.</span>
            </li>
            <li>
              <code class="text-base-content font-mono">lang</code>:
              <span i18n="@@privacy.s7Li3">el idioma que elegiste, durante un año.</span>
            </li>
          </ul>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s7Outro">
            No usamos cookies de analítica, de publicidad ni de terceros. Tus claves y tus mensajes
            descifrados se guardan en IndexedDB, en tu navegador.
          </p>
        </section>

        <section aria-labelledby="changes-title" class="space-y-3" id="changes">
          <h2
            class="text-base-content text-xl font-semibold"
            i18n="@@privacy.s8Title"
            id="changes-title"
          >
            8. Cambios a este aviso
          </h2>
          <p class="text-ink-muted leading-relaxed" i18n="@@privacy.s8Body">
            Si cambiamos este aviso, publicaremos la nueva versión en esta misma página con su fecha
            de última actualización. Si el cambio afecta las finalidades o los encargados, lo
            indicaremos de forma visible en el sitio antes de aplicarlo.
          </p>
        </section>
      </main>

      <app-public-footer />
    </div>
  `,
})
export class PrivacyPage {}
