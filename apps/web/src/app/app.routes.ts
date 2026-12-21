import type { Type } from '@angular/core';
import type { Routes } from '@angular/router';

import { authRequiredGuard, guestOnlyGuard } from './auth/auth.guards';

export const routes: Routes = [
  {
    loadComponent: async (): Promise<Type<unknown>> => {
      const { HomePage } = await import('./pages/home/home.page');
      return HomePage;
    },
    path: '',
    title: () => $localize`:@@title.home:Komwasai · Mensajería cifrada de extremo a extremo`,
  },
  {
    canActivate: [guestOnlyGuard],
    loadComponent: async (): Promise<Type<unknown>> => {
      const { SignInPage } = await import('./pages/auth/sign-in.page');
      return SignInPage;
    },
    path: 'sign-in',
    title: () => $localize`:@@title.signIn:Entrar · Komwasai`,
  },
  {
    canActivate: [guestOnlyGuard],
    loadComponent: async (): Promise<Type<unknown>> => {
      const { SignUpPage } = await import('./pages/auth/sign-up.page');
      return SignUpPage;
    },
    path: 'sign-up',
    title: () => $localize`:@@title.signUp:Crear cuenta · Komwasai`,
  },
  {
    canActivate: [authRequiredGuard],
    loadComponent: async (): Promise<Type<unknown>> => {
      const { ChatPlaceholderPage } = await import('./pages/chat/chat-placeholder.page');
      return ChatPlaceholderPage;
    },
    path: 'chat',
    title: () => $localize`:@@title.chat:Chat · Komwasai`,
  },
  {
    loadComponent: async (): Promise<Type<unknown>> => {
      const { PrivacyPage } = await import('./pages/legal/privacy.page');
      return PrivacyPage;
    },
    path: 'privacy',
    title: () => $localize`:@@title.privacy:Aviso de Privacidad · Komwasai`,
  },
  {
    loadComponent: async (): Promise<Type<unknown>> => {
      const { TermsPage } = await import('./pages/legal/terms.page');
      return TermsPage;
    },
    path: 'terms',
    title: () => $localize`:@@title.terms:Términos y Condiciones · Komwasai`,
  },
  {
    path: '**',
    redirectTo: '',
  },
];
