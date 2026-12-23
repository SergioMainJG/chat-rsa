import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { hasLiveSessionHint } from '../../auth/auth-session';
import { AuthFailureError, AuthService } from '../../auth/auth.service';
import { SignInPage } from './sign-in.page';
import { SignUpPage } from './sign-up.page';

function asHtmlElement(node: unknown): HTMLElement {
  if (!(node instanceof HTMLElement)) {
    throw new TypeError('Expected an HTMLElement');
  }
  return node;
}

describe('Auth pages & session hint', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SignInPage, SignUpPage],
      providers: [provideHttpClient(), provideRouter([])],
    }).compileComponents();
  });

  it('toggles password visibility on SignInPage', () => {
    const fixture = TestBed.createComponent(SignInPage);
    fixture.detectChanges();
    const el = asHtmlElement(fixture.nativeElement);

    const passwordInput = el.querySelector<HTMLInputElement>('#sign-in-password');
    const toggle = el.querySelector<HTMLButtonElement>('[data-password-toggle]');
    expect(passwordInput?.type).toBe('password');

    toggle?.click();
    fixture.detectChanges();
    expect(passwordInput?.type).toBe('text');
  });

  it('renders SignUpPage with terms checkbox, short privacy notice, aside, and legal links', () => {
    const fixture = TestBed.createComponent(SignUpPage);
    fixture.detectChanges();
    const el = asHtmlElement(fixture.nativeElement);

    expect(el.querySelector('h1')?.textContent).toContain('Crear cuenta');
    expect(el.querySelector('#sign-up-terms')).not.toBeNull();
    expect(el.querySelector('#privacy-notice')?.textContent).toContain('ARCO');
    expect(el.querySelector('aside')?.textContent).toContain('Tus claves se crean en este dispositivo.');
    expect(el.querySelector('a[href="/terms"]')).not.toBeNull();
    expect(el.querySelector('a[href="/privacy"]')).not.toBeNull();
  });

  it('marks the sign-in form aria-busy while the request is in flight, and clears it afterwards', async () => {
    const pending = Promise.withResolvers<{ id: number; name: string }>();
    const signIn = vi.fn<() => Promise<{ id: number; name: string }>>(async () => pending.promise);
    TestBed.overrideProvider(AuthService, { useValue: { signIn } });
    const fixture = TestBed.createComponent(SignInPage);
    fixture.detectChanges();
    const el = asHtmlElement(fixture.nativeElement);
    const form = el.querySelector('form');
    const name = el.querySelector<HTMLInputElement>('#sign-in-name');
    const password = el.querySelector<HTMLInputElement>('#sign-in-password');
    if (!form || !name || !password) {
      throw new Error('sign-in form not rendered');
    }
    expect(form.getAttribute('aria-busy')).toBeNull();

    name.value = 'zen';
    name.dispatchEvent(new Event('input'));
    password.value = 'correct horse battery staple';
    password.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    fixture.detectChanges();

    expect(signIn).toHaveBeenCalledTimes(1);
    expect(form.getAttribute('aria-busy')).toBe('true');
    expect(el.querySelector('fieldset')?.disabled).toBe(true);

    pending.resolve({ id: 1, name: 'zen' });
    await tick();
    fixture.detectChanges();
    expect(form.getAttribute('aria-busy')).toBeNull();
    expect(el.querySelector('fieldset')?.disabled).toBe(false);
  });

  it('clears aria-busy and re-enables the sign-in form after a rejected request', async () => {
    const pending = Promise.withResolvers<{ id: number; name: string }>();
    const signIn = vi.fn<() => Promise<{ id: number; name: string }>>(async () => pending.promise);
    TestBed.overrideProvider(AuthService, { useValue: { signIn } });
    const fixture = TestBed.createComponent(SignInPage);
    fixture.detectChanges();
    const el = asHtmlElement(fixture.nativeElement);
    const form = submitForm(el, {
      '#sign-in-name': 'zen',
      '#sign-in-password': 'correct horse battery staple',
    });
    await tick();
    fixture.detectChanges();
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(form.getAttribute('aria-busy')).toBe('true');
    expect(el.querySelector('fieldset')?.disabled).toBe(true);

    pending.reject(new AuthFailureError('Invalid credentials', 401, {}));
    await tick();
    fixture.detectChanges();
    expect(form.getAttribute('aria-busy')).toBeNull();
    expect(el.querySelector('fieldset')?.disabled).toBe(false);
    expect(el.querySelector('.form-message')?.textContent).toContain('Credenciales inválidas.');
  });

  it('marks the sign-up form aria-busy while the request is in flight, and re-enables it after a rejection', async () => {
    const pending = Promise.withResolvers<{ id: number; name: string }>();
    const signUp = vi.fn<() => Promise<{ id: number; name: string }>>(async () => pending.promise);
    TestBed.overrideProvider(AuthService, { useValue: { signUp } });
    const fixture = TestBed.createComponent(SignUpPage);
    fixture.detectChanges();
    const el = asHtmlElement(fixture.nativeElement);
    const terms = el.querySelector<HTMLInputElement>('#sign-up-terms');
    if (!terms) {
      throw new Error('sign-up terms checkbox not rendered');
    }
    expect(el.querySelector('form')?.getAttribute('aria-busy')).toBeNull();
    terms.click();
    const form = submitForm(el, {
      '#sign-up-name': 'zen',
      '#sign-up-password': 'correct horse battery staple',
    });
    await tick();
    fixture.detectChanges();

    expect(signUp).toHaveBeenCalledTimes(1);
    expect(form.getAttribute('aria-busy')).toBe('true');
    expect(el.querySelector('fieldset')?.disabled).toBe(true);

    pending.reject(new AuthFailureError('Username is already taken', 409, { name: 'Username is already taken' }));
    await tick();
    fixture.detectChanges();
    expect(form.getAttribute('aria-busy')).toBeNull();
    expect(el.querySelector('fieldset')?.disabled).toBe(false);
    expect(el.querySelector('#sign-up-name-error')).not.toBeNull();
  });

  it('evaluates session hint expiry accurately', () => {
    const now = 1_700_000_000_000;
    const future = Math.floor(now / 1000) + 300;
    const past = Math.floor(now / 1000) - 10;

    expect(hasLiveSessionHint(`chat_rsa_session_hint=${future}`, now)).toBe(true);
    expect(hasLiveSessionHint(`chat_rsa_session_hint=${past}`, now)).toBe(false);
    expect(hasLiveSessionHint('chat_rsa_session_hint=notanumber', now)).toBe(false);
    expect(hasLiveSessionHint('', now)).toBe(false);
  });
});

/** Types each value into the input its selector names, submits the page's form and returns it. */
function submitForm(el: HTMLElement, values: Readonly<Record<string, string>>): HTMLFormElement {
  const form = el.querySelector('form');
  if (!form) {
    throw new Error('form not rendered');
  }
  for (const [selector, value] of Object.entries(values)) {
    const input = el.querySelector<HTMLInputElement>(selector);
    if (!input) {
      throw new Error(`${selector} not rendered`);
    }
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  return form;
}

async function tick(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}
