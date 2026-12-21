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
    <div class="bg-base-100 text-base-content flex min-h-dvh flex-col">
      <app-public-header pagePath="/sign-in" [showSignUp]="true" />

      <main
        class="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-4 py-12"
        id="main"
        tabindex="-1"
      >
        <div class="card border-surface-line bg-neutral text-neutral-content border p-7 shadow-lg">
          <h1 class="text-on-surface text-2xl font-bold tracking-tight" i18n="@@auth.signInTitle">
            Entrar a Komwasai
          </h1>
          <p class="text-on-surface-muted mt-1.5 text-sm" i18n="@@auth.signInLead">
            Usa tu nombre de usuario y contraseña para abrir tus conversaciones.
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
                for="sign-in-name"
                i18n="@@auth.usernameLabel"
              >
                Nombre de usuario
              </label>
              <input
                autocomplete="username"
                class="input border-surface-control-line bg-neutral text-on-surface w-full border"
                id="sign-in-name"
                type="text"
                [attr.aria-describedby]="nameError() ? 'sign-in-name-error' : null"
                [attr.aria-invalid]="nameError() ? 'true' : null"
                [formField]="signInForm.name"
              />
              @if (nameError()) {
                <p
                  class="text-danger-on-surface text-xs font-medium"
                  id="sign-in-name-error"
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
                  for="sign-in-password"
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
              <input
                autocomplete="current-password"
                class="input border-surface-control-line bg-neutral text-on-surface w-full border"
                id="sign-in-password"
                [attr.aria-describedby]="passwordError() ? 'sign-in-password-error' : null"
                [attr.aria-invalid]="passwordError() ? 'true' : null"
                [formField]="signInForm.password"
                [type]="showPassword() ? 'text' : 'password'"
              />
              @if (passwordError()) {
                <p
                  class="text-danger-on-surface text-xs font-medium"
                  id="sign-in-password-error"
                  role="alert"
                >
                  {{ passwordError() }}
                </p>
              }
            </div>

            <button
              class="btn btn-primary min-h-12 w-full rounded-full text-base font-semibold"
              type="submit"
              [disabled]="submitting()"
            >
              @if (submitting()) {
                <span i18n="@@auth.submitting">Entrando…</span>
              } @else {
                <span i18n="@@nav.signIn">Entrar</span>
              }
            </button>
          </form>

          <p class="text-on-surface-muted mt-6 text-center text-sm">
            <span i18n="@@auth.noAccount">¿Todavía no tienes cuenta?</span>
            <a
              class="text-accent ms-1 font-semibold underline underline-offset-4"
              i18n="@@nav.signUp"
              routerLink="/sign-up"
            >
              Crear cuenta
            </a>
          </p>
        </div>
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
