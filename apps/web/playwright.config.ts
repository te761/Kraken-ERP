import { defineConfig, devices } from '@playwright/test';

// Browser-Tests gegen die gebaute Oberfläche und eine echte API mit Demodaten (Aufruf: scripts/e2e.sh)
const API_PORT = Number(process.env.E2E_API_PORT ?? 3170);
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5170);
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_e2e';

export default defineConfig({
  testDir: './e2e',
  outputDir: './e2e/results',
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  workers: 4,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  use: {
    ...devices['Desktop Chrome'],
    baseURL: `http://localhost:${WEB_PORT}`,
    locale: 'de-DE',
    timezoneId: 'Europe/Berlin',
    actionTimeout: 10_000,
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'anmelden', testMatch: /login\.setup\.ts/ },
    { name: 'browser', testMatch: /\.spec\.ts/, dependencies: ['anmelden'], use: { storageState: 'e2e/.auth/admin.json' } },
  ],
  webServer: [
    {
      command: 'node e2e/start-api.mjs',
      url: `http://localhost:${API_PORT}/api/health`,
      timeout: 180_000,
      reuseExistingServer: false,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
      env: { DATABASE_URL, PORT: String(API_PORT), ADMIN_PASSWORD: 'e2e-admin-1', DISABLE_JOBS: '1' },
    },
    {
      command: `npx vite preview --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      reuseExistingServer: false,
      env: { API_URL: `http://localhost:${API_PORT}` },
    },
  ],
});
