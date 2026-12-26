// Overridable via JEST_RETRY_TIMES (e.g. the nightly zero-retry flake hunt).
// Honours an explicit 0 so retries can be forced off; an unset/blank/negative/
// non-integer value falls back to the default of 1 rather than coercing to 0.
const rawJestRetries = process.env.JEST_RETRY_TIMES;
if (!process.env.PIPELINE_DESTINATION_HOSTNAME_ALLOWLIST?.trim()) {
  process.env.PIPELINE_DESTINATION_HOSTNAME_ALLOWLIST = 'example.test';
}
const parsedJestRetries = rawJestRetries ? Number(rawJestRetries) : NaN;
jest.retryTimes(
  Number.isInteger(parsedJestRetries) && parsedJestRetries >= 0
    ? parsedJestRetries
    : 1,
  { logErrorsBeforeRetry: true },
);

// A test that timed out inside jest.isolateModulesAsync leaves Jest in isolated
// mode, and the next isolated test in the file would then be refused.
afterEach(() => {
  const guard = Reflect.get(
    globalThis,
    Symbol.for('clicksec.jestTimeoutGuard'),
  );
  if (guard?.testTimedOut()) jest.resetModules();
});

// http-proxy-middleware v4 is ESM-only and Jest's CJS module loader cannot
// load ESM packages. Auto-mock since no test exercises the proxy directly.
jest.mock('http-proxy-middleware', () => ({
  createProxyMiddleware: jest.fn(() => jest.fn()),
}));

// Suppress noisy console output during test runs.
// - debug/info: ClickHouse query logging, server startup messages
// - warn: expected column-not-found warnings from renderChartConfig on CTE tables
jest.spyOn(console, 'debug').mockImplementation(() => {});
jest.spyOn(console, 'info').mockImplementation(() => {});
jest.spyOn(console, 'warn').mockImplementation(() => {});

// Mock alert notification functions to prevent HTTP calls during tests
jest.mock('@/utils/slack', () => ({
  ...jest.requireActual('@/utils/slack'),
  postMessageToWebhook: jest.fn().mockResolvedValue(null),
}));

// Mock global fetch for generic webhook calls
global.fetch = jest.fn().mockResolvedValue({
  ok: true,
  text: jest.fn().mockResolvedValue(''),
  json: jest.fn().mockResolvedValue({}),
} as any);
