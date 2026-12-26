import { defineConfig, devices } from '@playwright/test';

/**
 * Browser acceptance against a running ClickSec reference deployment
 * (smoke-tests/reference-deployment), not the E2E stack: no web server, no
 * global setup, no seeded data and no request interception. The reference
 * smoke drives it after it has streamed real events through an applied
 * pipeline; see pipeline-syslog.bats.
 */
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.reference\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  timeout: 120_000,
  use: {
    baseURL: process.env.CLICKSEC_REFERENCE_BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  outputDir:
    process.env.CLICKSEC_REFERENCE_OUTPUT_DIR ?? 'test-results/reference',
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
