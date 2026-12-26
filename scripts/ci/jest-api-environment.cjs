const { TestEnvironment } = require('jest-environment-node');

const { withTimeoutGuard } = require('./jest-timeout-guard.cjs');

// API tests have no page to protect, but they do change process-wide state. A
// body that is only slow gets this long to finish and put everything back.
module.exports = withTimeoutGuard(TestEnvironment, { graceMs: 30_000 });
