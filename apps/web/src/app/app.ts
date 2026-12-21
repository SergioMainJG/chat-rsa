import { Component } from '@angular/core';
import { RouterOutlet } from '@angular/router';

/** Application shell: one `main` landmark that hosts the routed page. */
@Component({
  imports: [RouterOutlet],
  selector: 'app-root',
  template: `<main class="min-h-dvh" id="main" tabindex="-1"><router-outlet /></main>`,
})
export class App {}
