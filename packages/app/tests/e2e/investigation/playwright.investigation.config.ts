import { defineConfig, devices } from '@playwright/test';

/** Own disposable managed stack. No global auth fixture or intercepted API. */
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.product\.spec\.ts$/,
  testIgnore:
    process.env.CLICKSEC_ARCHIVE_AGE_PRODUCT === 'true'
      ? []
      : ['**/genuineArchiveExpiry.product.spec.ts'],
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [['list']],
  timeout: 240000,
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  outputDir: '../../../test-results/investigation-product',
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
