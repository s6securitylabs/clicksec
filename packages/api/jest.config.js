const { createJsWithTsPreset } = require('ts-jest');

const tsJestTransformCfg = createJsWithTsPreset({
  tsconfig: {
    // TypeScript 6 requires an explicit rootDir when compiling a subset of
    // files (ts-jest compiles per-file), otherwise it errors with TS5011.
    rootDir: './src',
  },
});

/** @type {import("jest").Config} **/
module.exports = {
  ...tsJestTransformCfg,
  setupFilesAfterEnv: ['<rootDir>/../jest.setup.ts'],
  setupFiles: [
    'dotenv-expand/config',
    '<rootDir>/../../../scripts/ci/jest-unit-policy.cjs',
  ],
  // node, plus a guard that keeps a timed-out test away from the next one.
  testEnvironment: '<rootDir>/../../../scripts/ci/jest-api-environment.cjs',
  verbose: true,
  rootDir: './src',
  testMatch: ['**/__tests__/**/*.test.ts?(x)'],
  testPathIgnorePatterns: [
    '<rootDir>/node_modules/',
    '.*\\.(?:live|int)\\.test\\.[cm]?[jt]sx?$',
  ],
  testTimeout: 30000,
  transformIgnorePatterns: ['/node_modules/(?!canonicalize/)'],
  moduleNameMapper: {
    '@/(.*)$': '<rootDir>/$1',
  },
};
