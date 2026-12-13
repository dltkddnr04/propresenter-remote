import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'e2e/hermetic',
  timeout: 30_000,
  workers: 1,
  fullyParallel: false,
  outputDir: 'e2e-artifacts/hermetic',
  use: { baseURL: 'http://127.0.0.1:4175', browserName: 'chromium', headless: true, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: { command: 'node e2e/hermetic/mock-server.mjs', url: 'http://127.0.0.1:4175/__test/state', reuseExistingServer: false, timeout: 10_000 },
});
