import { defineConfig } from '@playwright/test';

import investigation from '../investigation/playwright.investigation.config';

/** Authenticated, disposable data and actual evaluator; no intercepted routes. */
export default defineConfig({
  ...investigation,
  testDir: '.',
  outputDir: '../../../test-results/security-investigation-product',
});
