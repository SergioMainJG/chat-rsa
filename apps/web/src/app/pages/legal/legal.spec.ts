import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { PrivacyPage } from './privacy.page';
import { TermsPage } from './terms.page';

function asHtmlElement(node: unknown): HTMLElement {
  if (!(node instanceof HTMLElement)) {
    throw new TypeError('Expected an HTMLElement');
  }
  return node;
}

describe('Legal pages', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PrivacyPage, TermsPage],
      providers: [provideRouter([])],
    }).compileComponents();
  });

  it('renders PrivacyPage with all 8 sections and language switcher', () => {
    const fixture = TestBed.createComponent(PrivacyPage);
    fixture.detectChanges();
    const el = asHtmlElement(fixture.nativeElement);

    expect(el.querySelector('h1')?.textContent).toContain('Aviso de Privacidad');
    expect(el.querySelectorAll('main section').length).toBe(8);
    expect(el.querySelector('[data-lang-switch]')?.getAttribute('href')).toBe('/privacy?lang=en');
  });

  it('renders TermsPage with all 7 sections and data-terms-version', () => {
    const fixture = TestBed.createComponent(TermsPage);
    fixture.detectChanges();
    const el = asHtmlElement(fixture.nativeElement);

    expect(el.querySelector('h1')?.textContent).toContain('Términos y Condiciones');
    expect(el.querySelectorAll('main section').length).toBe(7);
    expect(el.querySelector('[data-terms-version]')?.getAttribute('data-terms-version')).toBe('2026-12-18');
    expect(el.querySelector('[data-lang-switch]')?.getAttribute('href')).toBe('/terms?lang=en');
  });
});
