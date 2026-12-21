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
        class="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-4 py-12"
        id="main"
        tabindex="-1"
      >
        <div class="card border-surface-line bg-neutral text-neutral-content border p-7 shadow-lg">
          <h1 class="text-on-surface text-2xl font-bold tracking-tight" i18n="@@auth.signUpTitle">
            Crear cuenta
          </h1>
          <p class="text-on-surface-muted mt-1.5 text-sm" i18n="@@auth.signUpLead">
            Solo necesitas un nombre de usuario y una contraseña segura. Sin correo ni teléfono.
          </p>

          @if (formError()) {
            <div
              class="border-danger-on-surface/30 bg-danger-on-surface/10 text-danger-on-surface mt-4 rounded-xl border px-4 py-3 text-sm font-medium"
              role="alert"
            >
              {{ formError() }}
            </div>
          }

          <form class="mt-6 space-y-5" novalidate (submit)="onSubmit($event)">
            <div class="space-y-1.5">
              <label
                class="text-on-surface block text-sm font-semibold"
                for="sign-up-name"
                i18n="@@auth.usernameLabel"
              >
                Nombre de usuario
              </label>
              <p
                class="text-on-surface-muted text-xs"
                id="sign-up-name-hint"
                i18n="@@auth.usernameHint"
              >
                Solo letras y números, sin espacios (máximo 64 caracteres).
              </p>
              <input
                autocomplete="username"
                class="input border-surface-control-line bg-neutral text-on-surface w-full border"
                id="sign-up-name"
                type="text"
                [attr.aria-describedby]="
                  nameError() ? 'sign-up-name-hint sign-up-name-error' : 'sign-up-name-hint'
                "
                [attr.aria-invalid]="nameError() ? 'true' : null"
                [formField]="signUpForm.name"
              />
              @if (nameError()) {
                <p
                  class="text-danger-on-surface text-xs font-medium"
                  id="sign-up-name-error"
                  role="alert"
                >
                  {{ nameError() }}
                </p>
              }
            </div>

            <div class="space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <label
                  class="text-on-surface block text-sm font-semibold"
                  for="sign-up-password"
                  i18n="@@auth.passwordLabel"
                >
                  Contraseña
                </label>
                <button
                  class="text-accent min-h-8 text-xs font-semibold underline underline-offset-4"
                  data-password-toggle
                  type="button"
                  [attr.aria-pressed]="showPassword()"
                  (click)="togglePassword()"
                >
                  @if (showPassword()) {
                    <span i18n="@@auth.hidePassword">Ocultar</span>
                  } @else {
                    <span i18n="@@auth.showPassword">Mostrar</span>
                  }
                </button>
              </div>
              <p
                class="text-on-surface-muted text-xs"
                id="sign-up-password-hint"
                i18n="@@auth.passwordHint"
              >
                Usa una frase larga o difícil de adivinar; se valida en el servidor.
              </p>
              <input
                autocomplete="new-password"
                class="input border-surface-control-line bg-neutral text-on-surface w-full border"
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
              @if (passwordError()) {
                <p
                  class="text-danger-on-surface text-xs font-medium"
                  id="sign-up-password-error"
                  role="alert"
                >
                  {{ passwordError() }}
                </p>
              }
            </div>

            <div class="space-y-1.5">
              <div class="flex items-start gap-3">
                <input
                  class="checkbox checkbox-primary border-surface-control-line mt-0.5"
                  id="sign-up-terms"
                  type="checkbox"
                  [attr.aria-describedby]="termsError() ? 'sign-up-terms-error' : null"
                  [attr.aria-invalid]="termsError() ? 'true' : null"
                  [formField]="signUpForm.acceptedTerms"
                />
                <label class="text-on-surface text-xs leading-relaxed" for="sign-up-terms">
                  <span i18n="@@auth.acceptTermsPrefix">Acepto los</span>
                  <a
                    class="text-accent mx-1 font-semibold underline underline-offset-4"
                    i18n="@@legal.termsTitle"
                    routerLink="/terms"
                  >
                    Términos y Condiciones
                  </a>
                  <span i18n="@@auth.acceptTermsMiddle">y he leído el</span>
                  <a
                    class="text-accent ms-1 font-semibold underline underline-offset-4"
                    i18n="@@legal.privacyTitle"
                    routerLink="/privacy"
                  >
                    Aviso de Privacidad </a
                  >.
                </label>
              </div>
              @if (termsError()) {
                <p
                  class="text-danger-on-surface text-xs font-medium"
                  id="sign-up-terms-error"
                  role="alert"
                >
                  {{ termsError() }}
                </p>
              }
            </div>

            <button
              class="btn btn-primary min-h-12 w-full rounded-full text-base font-semibold"
              type="submit"
              [disabled]="submitting()"
            >
              @if (submitting()) {
                <span i18n="@@auth.creatingAccount">Creando cuenta…</span>
              } @else {
                <span i18n="@@nav.signUp">Crear cuenta</span>
              }
            </button>
          </form>

          <p class="text-on-surface-muted mt-6 text-center text-sm">
            <span i18n="@@home.haveAccount">¿Ya tienes cuenta?</span>
            <a
              class="text-accent ms-1 font-semibold underline underline-offset-4"
              i18n="@@nav.signIn"
              routerLink="/sign-in"
            >
              Entrar
            </a>
          </p>
        </div>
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
