import { Component, computed, inject, LOCALE_ID, signal } from '@angular/core';
import { form, FormField, submit, validateStandardSchema } from '@angular/forms/signals';
import { Router, RouterLink } from '@angular/router';

import { signInFormSchema, type SignInModel, translateAuthError } from '../../auth/auth.schemas';
import { AuthService, isAuthFailure } from '../../auth/auth.service';
import { PublicHeader } from '../../shared/public-header';

@Component({
  imports: [FormField, PublicHeader, RouterLink],
  selector: 'app-sign-in-page',
  template: `
    <div class="page">
      <app-public-header pagePath="/sign-in" [showSignIn]="false" [showSignUp]="true" />

      <main class="auth shell" id="main" tabindex="-1">
        <section class="auth-panel" id="auth-panel">
          <h1 i18n="@@auth.signInTitle">Entrar</h1>
          <p class="auth-intro" i18n="@@auth.signInLead">
            Usa el nombre y la contraseña con los que te registraste.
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
                <label for="sign-in-name" i18n="@@auth.usernameLabel">Nombre</label>
                <input
                  autocapitalize="none"
                  autocomplete="username"
                  autocorrect="off"
                  id="sign-in-name"
                  spellcheck="false"
                  type="text"
                  [attr.aria-describedby]="nameError() ? 'sign-in-name-error' : null"
                  [attr.aria-invalid]="nameError() ? 'true' : null"
                  [formField]="signInForm.name"
                />
                @if (nameError()) {
                  <p class="field-error" id="sign-in-name-error" role="alert">
                    {{ nameError() }}
                  </p>
                }
              </div>

              <div class="field">
                <label for="sign-in-password" i18n="@@auth.passwordLabel">Contraseña</label>
                <div class="password-control">
                  <input
                    autocomplete="current-password"
                    id="sign-in-password"
                    [attr.aria-describedby]="passwordError() ? 'sign-in-password-error' : null"
                    [attr.aria-invalid]="passwordError() ? 'true' : null"
                    [formField]="signInForm.password"
                    [type]="showPassword() ? 'text' : 'password'"
                  />
                  <button
                    aria-controls="sign-in-password"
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
                  <p class="field-error" id="sign-in-password-error" role="alert">
                    {{ passwordError() }}
                  </p>
                }
              </div>

              @if (formError()) {
                <p class="form-message" role="alert">{{ formError() }}</p>
              }

              <button class="button-primary" type="submit">
                @if (submitting()) {
                  <span i18n="@@auth.submitting">Entrando…</span>
                } @else {
                  <span i18n="@@nav.signIn">Entrar</span>
                }
              </button>
            </fieldset>
          </form>

          <p class="switch">
            <span i18n="@@auth.noAccount">¿No tienes cuenta?</span>
            <a class="ms-1" i18n="@@auth.createOne" routerLink="/sign-up"> Crea una </a>
          </p>
        </section>

        <aside
          aria-label="Sobre tu privacidad"
          class="auth-aside"
          i18n-aria-label="@@auth.asideAria"
        >
          <p class="auth-aside-lead" i18n="@@auth.signInAsideLead">
            Solo tú y tus contactos pueden leer tus mensajes.
          </p>
          <p class="auth-aside-note" i18n="@@auth.signInAsideNote">
            Cada mensaje se cifra en tu dispositivo con X25519, HKDF-SHA256 y AES-256-GCM antes de
            enviarse. Nuestro servidor solo guarda texto cifrado que no puede leer.
          </p>
        </aside>
      </main>
    </div>
  `,
})
export class SignInPage {
  protected readonly formError = signal('');
  private readonly locale = inject(LOCALE_ID);
  protected readonly isSpanish = computed(() => this.locale.toLowerCase().startsWith('es'));

  protected readonly model = signal<SignInModel>({ name: '', password: '' });
  protected readonly serverFieldErrors = signal<Readonly<Record<string, string>>>({});
  protected readonly signInForm = form(this.model, (path) => {
    // ArkType schemas are callable; wrap in a factory so Angular doesn't invoke the schema as a factory.
    validateStandardSchema(path, () => signInFormSchema);
  });
  protected readonly nameError = computed(() => {
    const server = this.serverFieldErrors()['name'];
    if (server) {
      return translateAuthError(server, this.isSpanish());
    }
    const state = this.signInForm.name();
    if (!state.touched() || state.errors().length === 0) {
      return '';
    }
    return this.isSpanish()
      ? 'Escribe un nombre de usuario válido (solo letras y números).'
      : 'Enter a valid user name (letters and numbers only).';
  });
  protected readonly passwordError = computed(() => {
    const server = this.serverFieldErrors()['password'];
    if (server) {
      return translateAuthError(server, this.isSpanish());
    }
    const state = this.signInForm.password();
    if (!state.touched() || state.errors().length === 0) {
      return '';
    }
    return this.isSpanish() ? 'Escribe tu contraseña.' : 'Enter your password.';
  });
  protected readonly showPassword = signal(false);

  protected readonly submitting = signal(false);

  private readonly auth = inject(AuthService);

  private readonly router = inject(Router);

  protected onSubmit(event: Event): void {
    event.preventDefault();
    this.showPassword.set(false);
    this.formError.set('');
    this.serverFieldErrors.set({});

    void submit(this.signInForm, async () => {
      this.submitting.set(true);
      try {
        const { name, password } = this.model();
        await this.auth.signIn({ name: name.trim(), password });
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
