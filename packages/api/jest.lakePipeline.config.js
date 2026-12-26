const base = require('./jest.config.js');
module.exports = {
  ...base,
  testMatch: ['**/__tests__/lakePipelinePersistence.live.test.ts'],
  testTimeout: 120000,
};
