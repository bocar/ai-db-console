import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './apps/web/test',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4182',
    viewport: { width: 1440, height: 900 },
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'npm run build && npm start',
    url: 'http://127.0.0.1:4182',
    timeout: 120_000,
    reuseExistingServer: false,
    env: {
      AI_DB_ADMIN_PASSWORD: 'ui-test-password',
      AI_DB_DATA_DIR: 'test-results/ui-data',
      HOST: '127.0.0.1',
      PORT: '4182',
    },
  },
});
