const base = require('./jest.config.js');
module.exports = {
  ...base,
  setupFiles: [
    ...base.setupFiles,
    '<rootDir>/lake/testSupport/archiveNativeFetch.ts',
  ],
  testMatch: [
    '**/__tests__/archiveNative.live.test.ts',
    '**/__tests__/archiveManagedProduct.live.test.ts',
    '**/__tests__/archiveBucketSafety.live.test.ts',
  ],
  testTimeout: 240000,
};
