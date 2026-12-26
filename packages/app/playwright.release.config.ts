import { join } from 'node:path';

import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e/security-investigation',
  testMatch:
    process.env.CLICKSEC_RELEASE_UPSTREAM_CANCELLATION === '1'
      ? 'upstreamCancellation.product.spec.ts'
      : process.env.CLICKSEC_RELEASE_QUERY_ACCOUNTING === '1'
        ? 'queryAccounting.product.spec.ts'
        : 'integratedRelease.product.spec.ts',
  // Load the existing Node ESM proof modules without converting them to CommonJS.
  build: { external: ['**/scripts/clicksec/**', '**/scripts/ci/**'] },
  workers: 1,
  ...(process.env.CLICKSEC_RELEASE_SINGLE_NODE_ARTIFACT === '1'
    ? { grepInvert: /packaged Live Tail evicts five-page history/ }
    : {}),
  retries: 0,
  timeout: 360000,
  expect: { timeout: 30000 },
  reporter: [
    ['list'],
    [
      'json',
      {
        outputFile: join(
          process.env.CLICKSEC_RELEASE_BROWSER_OUTPUT ?? 'test-results',
          'playwright-results.json',
        ),
      },
    ],
  ],
  outputDir: process.env.CLICKSEC_RELEASE_BROWSER_OUTPUT,
  use: {
    browserName: 'chromium',
    headless: true,
    viewport: { width: 1440, height: 1000 },
    // Traces persist session headers; retain sanitized query evidence and screenshots instead.
    trace: 'off',
    screenshot: 'only-on-failure',
    video: 'off',
  },
});
