import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { HomePage } from './home.page';

function asHtmlElement(node: unknown): HTMLElement {
  if (!(node instanceof HTMLElement)) {
    throw new TypeError('Expected an HTMLElement');
  }
  return node;
}

describe('HomePage', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HomePage],
      providers: [provideRouter([])],
    }).compileComponents();
  });

  it('renders the hero heading, server visibility section, and language switcher', () => {
    const fixture = TestBed.createComponent(HomePage);
    fixture.detectChanges();
    const el = asHtmlElement(fixture.nativeElement);

    expect(el.querySelector('h1')?.textContent).toContain('Solo tú y tus contactos');
    expect(el.querySelector('#server')).not.toBeNull();
    expect(el.querySelector('[data-lang-switch]')?.getAttribute('href')).toBe('/?lang=en');
  });

  it('expands an @angular/aria accordion panel when its trigger is clicked', async () => {
    const fixture = TestBed.createComponent(HomePage);
    fixture.detectChanges();
    await fixture.whenStable();
    const el = asHtmlElement(fixture.nativeElement);

    const trigger = el.querySelector<HTMLButtonElement>('button.faq-trigger');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');

    trigger?.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(el.textContent).toContain('X25519, HKDF-SHA256');
  });
});
