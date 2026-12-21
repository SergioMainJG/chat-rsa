import type { Type } from '@angular/core';
import type { Routes } from '@angular/router';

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
