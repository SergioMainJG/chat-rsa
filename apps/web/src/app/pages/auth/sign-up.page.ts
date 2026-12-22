import { Component, computed, inject, LOCALE_ID, signal } from '@angular/core';
import { form, FormField, submit, validateStandardSchema } from '@angular/forms/signals';
import { Router, RouterLink } from '@angular/router';

import { signUpFormSchema, type SignUpModel, translateAuthError } from '../../auth/auth.schemas';
import { AuthService, isAuthFailure } from '../../auth/auth.service';
import { PublicHeader } from '../../shared/public-header';

@Component({
  imports: [FormField, PublicHeader, RouterLink],
  selector: 'app-sign-up-page',
  template: `
    <div class="bg-base-100 text-base-content flex min-h-dvh flex-col">
      <app-public-header pagePath="/sign-up" [showSignUp]="false" />

      <main
        class="mx-auto grid w-full max-w-5xl flex-1 grid-cols-1 content-center items-center justify-center gap-10 px-4 py-8 md:px-6 lg:grid-cols-[minmax(0,28rem)_minmax(0,22rem)] lg:gap-12 lg:py-12"
        id="main"
        tabindex="-1"
      >
        <section
          class="bg-neutral text-on-surface grid gap-5 rounded-2xl p-6 [color-scheme:light] shadow-[0_24px_48px_-24px_rgb(6_3_40/70%)] sm:p-8 sm:pb-6"
          id="auth-panel"
        >
          <div class="space-y-2">
            <h1
              class="text-on-surface text-[clamp(1.75rem,1.5rem+1vw,2.25rem)] leading-[1.1] font-semibold tracking-[-0.025em]"
              i18n="@@auth.signUpTitle"
            >
              Crear cuenta
            </h1>
            <p class="text-on-surface-muted text-base" i18n="@@auth.signUpLead">
              Elige el nombre con el que te encontrarán tus contactos.
            </p>
          </div>

          @if (formError()) {
            <div
              class="bg-danger-on-surface/10 text-danger-on-surface rounded-xl px-4 py-3 text-sm font-medium"
              role="alert"
            >
              {{ formError() }}
            </div>
          }

          <form novalidate (submit)="onSubmit($event)">
            <fieldset class="grid min-w-0 gap-5 border-0 p-0" [disabled]="submitting()">
              <legend class="sr-only" i18n="@@auth.accountDetailsLegend">Datos de la cuenta</legend>

              <div class="grid gap-2">
                <label
                  class="text-on-surface text-base font-semibold"
                  for="sign-up-name"
                  i18n="@@auth.usernameLabel"
                >
                  Nombre
                </label>
                <p
                  class="text-on-surface-muted text-sm leading-snug"
                  id="sign-up-name-hint"
                  i18n="@@auth.usernameHint"
                >
                  Solo letras y números, sin espacios. Hasta 64 caracteres.
                </p>
                <input
                  autocapitalize="none"
                  autocomplete="username"
                  autocorrect="off"
                  class="border-surface-control-line bg-neutral text-on-surface hover:border-on-surface-muted focus-visible:border-accent min-h-11 w-full min-w-0 rounded-xl border px-3 py-2 text-base transition-colors"
                  id="sign-up-name"
                  spellcheck="false"
                  type="text"
                  [attr.aria-describedby]="
                    nameError() ? 'sign-up-name-hint sign-up-name-error' : 'sign-up-name-hint'
                  "
                  [attr.aria-invalid]="nameError() ? 'true' : null"
                  [formField]="signUpForm.name"
                />
                @if (nameError()) {
                  <p
                    class="text-danger-on-surface text-sm font-medium"
                    id="sign-up-name-error"
                    role="alert"
                  >
                    {{ nameError() }}
                  </p>
                }
              </div>

              <div class="grid gap-2">
                <label
                  class="text-on-surface text-base font-semibold"
                  for="sign-up-password"
                  i18n="@@auth.passwordLabel"
                >
                  Contraseña
                </label>
                <p
                  class="text-on-surface-muted text-sm leading-snug"
                  id="sign-up-password-hint"
                  i18n="@@auth.passwordHint"
                >
                  Usa una frase de contraseña larga y poco común que no incluya tu nombre.
                </p>
                <div class="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                  <input
                    autocomplete="new-password"
                    class="border-surface-control-line bg-neutral text-on-surface hover:border-on-surface-muted focus-visible:border-accent min-h-11 w-full min-w-0 rounded-xl border px-3 py-2 text-base transition-colors"
                    id="sign-up-password"
                    [attr.aria-describedby]="
                      passwordError()
                        ? 'sign-up-password-hint sign-up-password-error'
                        : 'sign-up-password-hint'
                    "
                    [attr.aria-invalid]="passwordError() ? 'true' : null"
                    [formField]="signUpForm.password"
                    [type]="showPassword() ? 'text' : 'password'"
                  />
                  <button
                    aria-controls="sign-up-password"
                    class="border-surface-control-line bg-neutral text-accent hover:bg-surface-soft aria-pressed:border-accent aria-pressed:bg-surface-soft inline-grid min-h-11 cursor-pointer place-items-center rounded-xl border px-4 text-sm font-semibold whitespace-nowrap transition-colors"
                    data-password-toggle
                    type="button"
                    [attr.aria-pressed]="showPassword()"
                    (click)="togglePassword()"
                  >
                    <span
                      class="col-start-1 row-start-1"
                      [class.invisible]="showPassword()"
                      i18n="@@auth.showPassword"
                    >
                      Mostrar contraseña
                    </span>
                    <span
                      class="col-start-1 row-start-1"
                      [class.invisible]="!showPassword()"
                      i18n="@@auth.hidePassword"
                    >
                      Ocultar contraseña
                    </span>
                  </button>
                </div>
                @if (passwordError()) {
                  <p
                    class="text-danger-on-surface text-sm font-medium"
                    id="sign-up-password-error"
                    role="alert"
                  >
                    {{ passwordError() }}
                  </p>
                }
              </div>

              <div class="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2">
                <input
                  class="accent-accent mt-0.5 size-5 cursor-pointer"
                  id="sign-up-terms"
                  type="checkbox"
                  [attr.aria-describedby]="termsError() ? 'sign-up-terms-error' : null"
                  [attr.aria-invalid]="termsError() ? 'true' : null"
                  [formField]="signUpForm.acceptedTerms"
                />
                <label class="text-on-surface text-[0.9375rem] leading-snug" for="sign-up-terms">
                  <span i18n="@@auth.acceptTermsPrefix">Acepto los</span>
                  <a
                    class="text-accent mx-1 font-semibold underline underline-offset-2"
                    i18n="@@legal.termsTitle"
                    routerLink="/terms"
                  >
                    Términos y Condiciones
                  </a>
                  <span i18n="@@auth.acceptTermsMiddle">y he leído el</span>
                  <a
                    class="text-accent ms-1 font-semibold underline underline-offset-2"
                    i18n="@@legal.privacyTitle"
                    routerLink="/privacy"
                  >
                    Aviso de Privacidad</a
                  >.
                </label>
                @if (termsError()) {
                  <p
                    class="text-danger-on-surface col-start-2 text-sm font-medium"
                    id="sign-up-terms-error"
                    role="alert"
                  >
                    {{ termsError() }}
                  </p>
                }
              </div>

              <p
                class="text-on-surface-muted text-[0.8125rem] leading-[1.45] text-pretty"
                id="privacy-notice"
              >
                <span i18n="@@auth.shortPrivacyPrefix">
                  Sergio Elias Arce Roldan (Boleo 50, Felipe Pescador, Cuauhtémoc, CDMX, México)
                  trata tu nombre de usuario, el hash de tu contraseña, tus claves públicas, tus
                  salas y los metadatos de tus mensajes (nunca su contenido, que va cifrado) solo
                  para darte el servicio y protegerlo contra abusos; no los usamos para publicidad.
                  Para limitar su uso o ejercer tus derechos ARCO escribe a
                  privacy&#64;komwasai.sergio-arce.me. Consulta el
                </span>
                <a
                  class="text-accent ms-1 font-semibold underline underline-offset-2"
                  i18n="@@auth.shortPrivacyLink"
                  routerLink="/privacy"
                >
                  Aviso de Privacidad Integral</a
                >.
              </p>

              <button
                class="btn btn-primary hover:bg-ok hover:text-field-deep mt-1 min-h-12 w-full rounded-full border-0 text-base font-semibold transition-colors"
                type="submit"
                [disabled]="submitting()"
              >
                @if (submitting()) {
                  <span i18n="@@auth.creatingAccount">Creando cuenta…</span>
                } @else {
                  <span i18n="@@nav.signUp">Crear cuenta</span>
                }
              </button>
            </fieldset>
          </form>

          <p class="border-surface-line text-on-surface-muted border-t pt-4 text-sm">
            <span i18n="@@home.haveAccount">¿Ya tienes cuenta?</span>
            <a
              class="text-accent ms-1 inline-flex min-h-11 items-center font-semibold underline underline-offset-2"
              i18n="@@nav.signIn"
              routerLink="/sign-in"
            >
              Entrar
            </a>
          </p>
        </section>

        <aside
          aria-label="Sobre tu privacidad"
          class="grid gap-4"
          i18n-aria-label="@@auth.asideAria"
        >
          <p
            class="text-ink max-w-[16ch] text-[clamp(1.5rem,1.125rem+1.5vw,2.5rem)] leading-[1.1] font-medium tracking-[-0.03em] text-balance"
            i18n="@@auth.signUpAsideLead"
          >
            Tus claves se crean en este dispositivo.
          </p>
          <p
            class="text-ink-muted max-w-[40ch] text-base leading-relaxed text-pretty"
            i18n="@@auth.signUpAsideNote"
          >
            La primera vez que abres el chat, este navegador crea tus claves de cifrado. La clave
            privada no se puede exportar, así que nunca sale de este dispositivo.
          </p>
        </aside>
      </main>
    </div>
  `,
})
export class SignUpPage {
  protected readonly formError = signal('');
  private readonly locale = inject(LOCALE_ID);
  protected readonly isSpanish = computed(() => this.locale.toLowerCase().startsWith('es'));

  protected readonly model = signal<SignUpModel>({
    acceptedTerms: false,
    name: '',
    password: '',
  });
  protected readonly serverFieldErrors = signal<Readonly<Record<string, string>>>({});
  protected readonly signUpForm = form(this.model, (path) => {
    // ArkType schemas are callable; wrap in a factory so Angular doesn't invoke the schema as a factory.
    validateStandardSchema(path, () => signUpFormSchema);
  });
  protected readonly nameError = computed(() => {
    const server = this.serverFieldErrors()['name'];
    if (server) {
      return translateAuthError(server, this.isSpanish());
    }
    const state = this.signUpForm.name();
    if (!state.touched() || state.errors().length === 0) {
      return '';
    }
    return this.isSpanish()
      ? 'Usa solo letras y números, sin espacios (máximo 64 caracteres).'
      : 'Use letters and numbers only, without spaces (max 64 characters).';
  });
  protected readonly passwordError = computed(() => {
    const server = this.serverFieldErrors()['password'];
    if (server) {
      return translateAuthError(server, this.isSpanish());
    }
    const state = this.signUpForm.password();
    if (!state.touched() || state.errors().length === 0) {
      return '';
    }
    return this.isSpanish() ? 'Escribe una contraseña válida.' : 'Enter a valid password.';
  });
  protected readonly showPassword = signal(false);

  protected readonly submitting = signal(false);

  protected readonly termsError = computed(() => {
    const server = this.serverFieldErrors()['acceptedTerms'];
    if (server) {
      return translateAuthError(server, this.isSpanish());
    }
    const state = this.signUpForm.acceptedTerms();
    if (!state.touched() || state.errors().length === 0) {
      return '';
    }
    return this.isSpanish()
      ? 'Debes aceptar los Términos y Condiciones.'
      : 'You must accept the terms and conditions.';
  });

  private readonly auth = inject(AuthService);

  private readonly router = inject(Router);

  protected onSubmit(event: Event): void {
    event.preventDefault();
    this.showPassword.set(false);
    this.formError.set('');
    this.serverFieldErrors.set({});

    void submit(this.signUpForm, async () => {
      this.submitting.set(true);
      try {
        const { name, password } = this.model();
        await this.auth.signUp({ acceptedTerms: true, name: name.trim(), password });
        await this.router.navigateByUrl('/chat');
      } catch (error: unknown) {
        if (isAuthFailure(error)) {
          this.serverFieldErrors.set(error.fieldErrors);
          if (Object.keys(error.fieldErrors).length === 0) {
            this.formError.set(translateAuthError(error.message, this.isSpanish()));
          }
        } else {
          this.formError.set(translateAuthError('An unexpected error occurred', this.isSpanish()));
        }
      } finally {
        this.submitting.set(false);
      }
    });
  }

  protected togglePassword(): void {
    this.showPassword.update((current) => !current);
  }
}
