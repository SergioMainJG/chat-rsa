import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { App } from './app';

describe('App shell', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [App], providers: [provideRouter([])] }).compileComponents();
  });

  it('renders one main landmark that hosts the routed page', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const root: HTMLElement = fixture.nativeElement;
    const main = root.querySelectorAll('main#main');
    expect(main).toHaveLength(1);
    expect(root.querySelector('main#main > router-outlet')).not.toBeNull();
  });

  it('keeps the scaffold placeholder out of the page', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.textContent).not.toContain('Hello, web');
  });
});
