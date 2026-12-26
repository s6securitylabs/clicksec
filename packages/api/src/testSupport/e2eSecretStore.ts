import { ensureTestSecretStore } from '@/testSupport/secretStore';

// Loaded before the API server of the browser tests (packages/app/
// playwright.config.ts). That server runs without the `age` program, and
// webhooks cannot be saved without encryption. Nothing in the app loads this file.
if (process.env.NODE_ENV !== 'test')
  throw new Error('This key store is for tests only');

void ensureTestSecretStore();
