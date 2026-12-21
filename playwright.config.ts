import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.PW_PORT ?? 4310);
const BASE_URL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  forbidOnly: Boolean(process.env.CI),
  fullyParallel: true,
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  reporter: 'list',
  retries: process.env.CI ? 1 : 0,
  testDir: './test/playwright',
  timeout: 30_000,
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
  },
  webServer: {
    command: `PORT=${PORT} NODE_ENV=test node apps/api/dist/main.js`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    url: `${BASE_URL}/api/health`,
  },
});
