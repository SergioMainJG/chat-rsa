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
    <div class="page">
      <app-public-header pagePath="/sign-up" [showSignUp]="false" />

      <main class="auth shell" id="main" tabindex="-1">
        <section class="auth-panel" id="auth-panel">
          <h1 i18n="@@auth.signUpTitle">Crear cuenta</h1>
          <p class="auth-intro" i18n="@@auth.signUpLead">
            Elige el nombre con el que te encontrarán tus contactos.
          </p>

          <form
            class="auth-form"
            novalidate
            [attr.aria-busy]="submitting() ? 'true' : null"
            (submit)="onSubmit($event)"
          >
            <fieldset [disabled]="submitting()">
              <legend class="visually-hidden" i18n="@@auth.accountDetailsLegend">
                Datos de la cuenta
              </legend>

              <div class="field">
                <label for="sign-up-name" i18n="@@auth.usernameLabel">Nombre</label>
                <p class="field-hint" id="sign-up-name-hint" i18n="@@auth.usernameHint">
                  Solo letras y números, sin espacios. Hasta 64 caracteres.
                </p>
                <input
                  autocapitalize="none"
                  autocomplete="username"
                  autocorrect="off"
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
                  <p class="field-error" id="sign-up-name-error" role="alert">
                    {{ nameError() }}
                  </p>
                }
              </div>

              <div class="field">
                <label for="sign-up-password" i18n="@@auth.passwordLabel">Contraseña</label>
                <p class="field-hint" id="sign-up-password-hint" i18n="@@auth.passwordHint">
                  Usa una frase de contraseña larga y poco común que no incluya tu nombre.
                </p>
                <div class="password-control">
                  <input
                    autocomplete="new-password"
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
                    class="password-toggle"
                    data-password-toggle
                    type="button"
                    [attr.aria-pressed]="showPassword()"
                    (click)="togglePassword()"
                  >
                    <span class="when-hidden" i18n="@@auth.showPassword">Mostrar contraseña</span>
                    <span class="when-shown" i18n="@@auth.hidePassword">Ocultar contraseña</span>
                  </button>
                </div>
                @if (passwordError()) {
                  <p class="field-error" id="sign-up-password-error" role="alert">
                    {{ passwordError() }}
                  </p>
                }
              </div>

              <div class="field-check">
                <input
                  id="sign-up-terms"
                  type="checkbox"
                  [attr.aria-describedby]="termsError() ? 'sign-up-terms-error' : null"
                  [attr.aria-invalid]="termsError() ? 'true' : null"
                  [formField]="signUpForm.acceptedTerms"
                />
                <label for="sign-up-terms">
                  <span i18n="@@auth.acceptTermsPrefix">Acepto los</span>
                  <a class="mx-1" i18n="@@legal.termsTitle" routerLink="/terms"
                    >Términos y Condiciones</a
                  >
                  <span i18n="@@auth.acceptTermsMiddle">y he leído el</span>
                  <a class="ms-1" i18n="@@legal.privacyTitle" routerLink="/privacy"
                    >Aviso de Privacidad</a
                  >.
                </label>
                @if (termsError()) {
                  <p class="field-error" id="sign-up-terms-error" role="alert">
                    {{ termsError() }}
                  </p>
                }
              </div>

              <p class="privacy-notice" id="privacy-notice">
                <span i18n="@@auth.shortPrivacyPrefix">
                  Sergio Elias Arce Roldan (Boleo 50, Felipe Pescador, Cuauhtémoc, CDMX, México)
                  trata tu nombre de usuario, el hash de tu contraseña, tus claves públicas, tus
                  salas y los metadatos de tus mensajes (nunca su contenido, que va cifrado) solo
                  para darte el servicio y protegerlo contra abusos; no los usamos para publicidad.
                  Para limitar su uso o ejercer tus derechos ARCO escribe a
                  privacy&#64;komwasai.sergio-arce.me. Consulta el
                </span>
                <a class="ms-1" i18n="@@auth.shortPrivacyLink" routerLink="/privacy"
                  >Aviso de Privacidad Integral</a
                >.
              </p>

              @if (formError()) {
                <p class="form-message" role="alert">{{ formError() }}</p>
              }

              <button class="button-primary" type="submit">
                @if (submitting()) {
                  <span i18n="@@auth.creatingAccount">Creando cuenta…</span>
                } @else {
                  <span i18n="@@nav.signUp">Crear cuenta</span>
                }
              </button>
            </fieldset>
          </form>

          <p class="switch">
            <span i18n="@@home.haveAccount">¿Ya tienes cuenta?</span>
            <a class="ms-1" i18n="@@nav.signIn" routerLink="/sign-in"> Entrar </a>
          </p>
        </section>

        <aside
          aria-label="Sobre tu privacidad"
          class="auth-aside"
          i18n-aria-label="@@auth.asideAria"
        >
          <p class="auth-aside-lead" i18n="@@auth.signUpAsideLead">
            Tus claves se crean en este dispositivo.
          </p>
          <p class="auth-aside-note" i18n="@@auth.signUpAsideNote">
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
