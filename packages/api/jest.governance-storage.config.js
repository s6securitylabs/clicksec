const archive = require('./jest.archive.config.js');
module.exports = {
  ...archive,
  testMatch: ['**/__tests__/storageProtection.live.test.ts'],
};
