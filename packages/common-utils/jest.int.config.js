const { createJsWithTsPreset } = require('ts-jest');

const { fixtureIgnorePatterns } = require('../../scripts/ci/int-suites.cjs');

const tsJestTransformCfg = createJsWithTsPreset();

/** @type {import("jest").Config} **/
module.exports = {
  ...tsJestTransformCfg,
  setupFiles: ['dotenv-expand/config'],
  testEnvironment: 'node',
  setupFilesAfterEnv: ['<rootDir>/../jest.setup.ts'],
  verbose: true,
  rootDir: './src',
  testMatch: ['**/__tests__/*.int.test.ts?(x)'],
  testPathIgnorePatterns: [
    '<rootDir>/node_modules/',
    // These run with jest.int-fixtures.config.js.
    ...fixtureIgnorePatterns('common-utils'),
  ],
  testTimeout: 30000,
  moduleNameMapper: {
    '@/(.*)$': '<rootDir>/$1',
  },
};
