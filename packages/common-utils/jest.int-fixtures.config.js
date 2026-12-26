const { fixtureTestMatch } = require('../../scripts/ci/int-suites.cjs');
const base = require('./jest.int.config.js');

/** @type {import("jest").Config} **/
module.exports = {
  ...base,
  testMatch: fixtureTestMatch('common-utils'),
  testPathIgnorePatterns: ['<rootDir>/node_modules/'],
};
