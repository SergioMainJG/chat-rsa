import { NgOptimizedImage } from '@angular/common';
import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

/** Site footer (legacy `.site-footer`): brand column plus three link columns. */
@Component({
  imports: [NgOptimizedImage, RouterLink],
  selector: 'app-public-footer',
  template: `
    <footer class="site-footer">
      <div class="shell site-footer-inner">
        <div class="footer-brand">
          <a class="brand" routerLink="/">
            <img alt="" class="brand-mark" height="32" ngSrc="assets/isotipo-96.webp" width="32" />
            <span class="brand-name">Komwasai</span>
          </a>
          <p i18n="@@footer.tagline">Mensajería cifrada de extremo a extremo.</p>
        </div>

        <nav aria-labelledby="footer-product" class="footer-column">
          <h2 i18n="@@footer.product" id="footer-product">Producto</h2>
          <ul>
            <li><a i18n="@@nav.signUp" routerLink="/sign-up"> Crear cuenta </a></li>
            <li><a i18n="@@nav.signIn" routerLink="/sign-in"> Entrar </a></li>
          </ul>
        </nav>

        <nav aria-labelledby="footer-security" class="footer-column">
          <h2 i18n="@@footer.security" id="footer-security">Seguridad</h2>
          <ul>
            <li>
              <a fragment="server" i18n="@@home.visibilityTitle" routerLink="/">
                Qué ve nuestro servidor
              </a>
            </li>
          </ul>
        </nav>

        <nav aria-labelledby="footer-legal" class="footer-column">
          <h2 i18n="@@footer.legal" id="footer-legal">Legal</h2>
          <ul>
            <li><a i18n="@@legal.privacyTitle" routerLink="/privacy"> Aviso de Privacidad </a></li>
            <li>
              <a i18n="@@legal.termsTitle" routerLink="/terms"> Términos y Condiciones </a>
            </li>
          </ul>
        </nav>
      </div>
    </footer>
  `,
})
export class PublicFooter {}
