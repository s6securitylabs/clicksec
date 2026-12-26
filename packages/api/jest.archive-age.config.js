const archive = require('./jest.archive.config.js');
module.exports = {
  ...archive,
  testMatch: ['**/__tests__/archiveExpiryAgeSeed.live.test.ts'],
};
