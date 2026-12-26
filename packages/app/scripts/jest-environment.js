const { TestEnvironment } = require('jest-environment-jsdom');

const {
  withTimeoutGuard,
} = require('../../../scripts/ci/jest-timeout-guard.cjs');

// setupTests.tsx parks a timed-out body at its next Testing Library call, so
// this wait is normally over at once.
module.exports = withTimeoutGuard(TestEnvironment, { graceMs: 5_000 });
