const base = require('./jest.config.js');
module.exports = {
  ...base,
  setupFiles: [
    ...base.setupFiles,
    '<rootDir>/lake/testSupport/archiveNativeFetch.ts',
  ],
  testMatch: ['**/__tests__/hotUsageReconciliation.live.test.ts'],
};
