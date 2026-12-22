import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { hasLiveSessionHint } from '../../auth/auth-session';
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
