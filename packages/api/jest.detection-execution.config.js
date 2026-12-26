const base = require('./jest.archive.config.js');
module.exports = {
  ...base,
  testMatch: ['**/__tests__/executionDelivery.int.test.ts'],
  testPathIgnorePatterns: ['<rootDir>/node_modules/'],
};
