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
              i18n="@@auth.signInTitle"
            >
              Entrar
            </h1>
            <p class="text-on-surface-muted text-base" i18n="@@auth.signInLead">
              Usa el nombre y la contraseña con los que te registraste.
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
                  for="sign-in-name"
                  i18n="@@auth.usernameLabel"
                >
                  Nombre
                </label>
                <input
                  autocapitalize="none"
                  autocomplete="username"
                  autocorrect="off"
                  class="border-surface-control-line bg-neutral text-on-surface hover:border-on-surface-muted focus-visible:border-accent min-h-11 w-full min-w-0 rounded-xl border px-3 py-2 text-base transition-colors"
                  id="sign-in-name"
                  spellcheck="false"
                  type="text"
                  [attr.aria-describedby]="nameError() ? 'sign-in-name-error' : null"
                  [attr.aria-invalid]="nameError() ? 'true' : null"
                  [formField]="signInForm.name"
                />
                @if (nameError()) {
                  <p
                    class="text-danger-on-surface text-sm font-medium"
                    id="sign-in-name-error"
                    role="alert"
                  >
                    {{ nameError() }}
                  </p>
                }
              </div>

              <div class="grid gap-2">
                <label
                  class="text-on-surface text-base font-semibold"
                  for="sign-in-password"
                  i18n="@@auth.passwordLabel"
                >
                  Contraseña
                </label>
                <div class="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                  <input
                    autocomplete="current-password"
                    class="border-surface-control-line bg-neutral text-on-surface hover:border-on-surface-muted focus-visible:border-accent min-h-11 w-full min-w-0 rounded-xl border px-3 py-2 text-base transition-colors"
                    id="sign-in-password"
                    [attr.aria-describedby]="passwordError() ? 'sign-in-password-error' : null"
                    [attr.aria-invalid]="passwordError() ? 'true' : null"
                    [formField]="signInForm.password"
                    [type]="showPassword() ? 'text' : 'password'"
                  />
                  <button
                    aria-controls="sign-in-password"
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
                    id="sign-in-password-error"
                    role="alert"
                  >
                    {{ passwordError() }}
                  </p>
                }
              </div>

              <button
                class="btn btn-primary hover:bg-ok hover:text-field-deep mt-1 min-h-12 w-full rounded-full border-0 text-base font-semibold transition-colors"
                type="submit"
                [disabled]="submitting()"
              >
                @if (submitting()) {
                  <span i18n="@@auth.submitting">Entrando…</span>
                } @else {
                  <span i18n="@@nav.signIn">Entrar</span>
                }
              </button>
            </fieldset>
          </form>

          <p class="border-surface-line text-on-surface-muted border-t pt-4 text-sm">
            <span i18n="@@auth.noAccount">¿No tienes cuenta?</span>
            <a
              class="text-accent ms-1 inline-flex min-h-11 items-center font-semibold underline underline-offset-2"
              i18n="@@auth.createOne"
              routerLink="/sign-up"
            >
              Crea una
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
            i18n="@@auth.signInAsideLead"
          >
            Solo tú y tus contactos pueden leer tus mensajes.
          </p>
          <p
            class="text-ink-muted max-w-[40ch] text-base leading-relaxed text-pretty"
            i18n="@@auth.signInAsideNote"
          >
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
