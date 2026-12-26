const { fixtureTestMatch } = require('../../scripts/ci/int-suites.cjs');
const base = require('./jest.int.config.js');

/** @type {import("jest").Config} **/
module.exports = {
  ...base,
  globalSetup: '<rootDir>/testSupport/scratchDatabasesSetup.ts',
  testMatch: fixtureTestMatch('api'),
  testPathIgnorePatterns: ['<rootDir>/node_modules/'],
};
