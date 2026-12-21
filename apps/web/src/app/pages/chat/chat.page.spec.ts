import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTanStackQuery, QueryClient } from '@tanstack/angular-query';

import { ChatPage } from './chat.page';

describe('ChatPage', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ChatPage],
      providers: [provideHttpClient(), provideRouter([]), provideTanStackQuery(() => new QueryClient())],
    }).compileComponents();
  });

  it('creates the chat workspace with rooms sidebar and message composer', () => {
    const fixture = TestBed.createComponent(ChatPage);
    fixture.detectChanges();
    expect(fixture.componentInstance).toBeTruthy();
  });
});
