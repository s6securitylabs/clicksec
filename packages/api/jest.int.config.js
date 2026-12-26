const { fixtureIgnorePatterns } = require('../../scripts/ci/int-suites.cjs');
const base = require('./jest.config.js');

/** @type {import("jest").Config} **/
module.exports = {
  ...base,
  // The managed integration entrypoint has its own admission and Docker guard.
  setupFiles: [
    'dotenv-expand/config',
    // Keeps Node's own fetch for a test that asks for it by name. All others
    // still get the mock from jest.setup.ts.
    '<rootDir>/lake/testSupport/archiveNativeFetch.ts',
  ],
  testMatch: ['**/__tests__/**/*.int.test.ts?(x)'],
  // Override the unit config's ignore list: it excludes `.int.test.ts`, which
  // would otherwise hide every integration test from this suite.
  testPathIgnorePatterns: [
    '<rootDir>/node_modules/',
    // These run with jest.int-fixtures.config.js.
    ...fixtureIgnorePatterns('api'),
  ],
};
