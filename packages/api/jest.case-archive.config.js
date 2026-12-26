const base = require('./jest.archive.config.js');
module.exports = {
  ...base,
  testMatch: ['**/__tests__/caseArchive.live.test.ts'],
};
