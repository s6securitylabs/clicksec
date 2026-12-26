import { ChildProcess, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';

jest.retryTimes(0);
jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  spawn: jest.fn(),
}));
// Build availability is not under test; this suite must require no builds.
jest.mock('node:path', () => ({
  ...jest.requireActual('node:path'),
  join: () => 'node:path',
}));

// Load the cross-package browser parent at runtime: a static import would pull
// the app sources outside the API's tsc rootDir. Exercise its narrow contract.
const { createInvestigationBrowserFixture } = jest.requireActual<{
  createInvestigationBrowserFixture: () => Promise<{
    command(value: { action: 'retention_restart' }): Promise<unknown>;
    close(): Promise<void>;
  }>;
}>('../../../../app/tests/e2e/investigation/productFixture');

function setExitCode(process: ChildProcess, exitCode: number) {
  // Node exposes this as readonly in its typings; only the simulated process
  // state changes here, without a cast or a real process exit.
  Object.defineProperty(process, 'exitCode', {
    value: exitCode,
    configurable: true,
  });
}

function child() {
  const process = Object.assign(new ChildProcess(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    send: jest.fn(() => true),
  });
  process.kill = jest.fn(() => {
    setExitCode(process, 0);
    // Deliver exit after the parent's cleanup handler is registered.
    void Promise.resolve().then(() => process.emit('exit', 0));
    return true;
  });
  return process;
}

const raw = [
  'EADDRINUSE',
  "CREATE USER owner IDENTIFIED BY 'owned-password';",
  'http://owner:owned-password@127.0.0.1:1234',
  'archive-proof-disposable-secret',
  '30dfe5f3-514d-400a-9544-a4d9e0ec5e4c',
  'd'.repeat(64),
  '-----BEGIN PRIVATE KEY-----\nprivate-key-bytes\n-----END PRIVATE KEY-----',
].join('\n');
const ready = {
  type: 'ready',
  apiPort: 41001,
  appPort: 41002,
  notificationUrl: 'http://127.0.0.1:41003',
  apiMode: 'packaged',
};
let fixtureChild: ReturnType<typeof child>;
let nextChild: ReturnType<typeof child>;
let nextStarted: Promise<void>;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  fixtureChild = child();
  nextChild = child();
  let started!: () => void;
  nextStarted = new Promise<void>(resolve => {
    started = resolve;
  });
  jest.mocked(spawn).mockReset();
  jest
    .mocked(spawn)
    .mockReturnValueOnce(fixtureChild)
    .mockImplementationOnce(() => {
      started();
      return nextChild;
    });
  jest.mocked(fetch).mockResolvedValue(new Response(null, { status: 200 }));
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

function rejection(promise: Promise<unknown>) {
  return promise.then(
    () => {
      throw new Error('Expected a bounded fixture failure');
    },
    error => {
      if (!(error instanceof Error))
        throw new Error('Expected an Error rejection');
      return error;
    },
  );
}
function appendRawOutput() {
  fixtureChild.stderr.emit('data', Buffer.from(raw));
}

it('sanitizes native fixture startup timeout output', async () => {
  const failure = rejection(createInvestigationBrowserFixture());
  appendRawOutput();
  await jest.advanceTimersByTimeAsync(180000);
  expect((await failure).message).toBe(
    'Native fixture startup timed out: EADDRINUSE',
  );
});

it('sanitizes an early native fixture exit', async () => {
  const failure = rejection(createInvestigationBrowserFixture());
  appendRawOutput();
  setExitCode(fixtureChild, 1);
  fixtureChild.emit('exit', 1);
  expect((await failure).message).toBe('Native fixture exited: EADDRINUSE');
});

it('sanitizes both startup IPC fields, including older runners that send raw error text', async () => {
  const failure = rejection(createInvestigationBrowserFixture());
  appendRawOutput();
  fixtureChild.emit('message', {
    type: 'startup_error',
    error: raw,
    diagnostic: raw,
  });
  expect((await failure).message).toBe(
    'Native fixture startup failed: EADDRINUSE',
  );
});

it('sanitizes production Next exit output', async () => {
  const failure = rejection(createInvestigationBrowserFixture());
  setExitCode(nextChild, 1);
  appendRawOutput();
  fixtureChild.emit('message', ready);
  await nextStarted;
  expect((await failure).message).toBe(
    'Actual production Next exited: EADDRINUSE',
  );
});

it('sanitizes Next/API proxy readiness timeout output', async () => {
  jest.mocked(fetch).mockResolvedValue(new Response(null, { status: 503 }));
  const failure = rejection(createInvestigationBrowserFixture());
  fixtureChild.emit('message', ready);
  await nextStarted;
  nextChild.stderr.emit('data', Buffer.from(raw));
  await jest.advanceTimersByTimeAsync(120000);
  expect((await failure).message).toBe(
    'Actual Next/API proxy did not start: EADDRINUSE',
  );
});

it('sanitizes command timeout output without relaxing its deadline', async () => {
  const startup = createInvestigationBrowserFixture();
  fixtureChild.emit('message', ready);
  const fixture = await startup;
  appendRawOutput();
  const failure = rejection(fixture.command({ action: 'retention_restart' }));
  await jest.advanceTimersByTimeAsync(120000);
  expect((await failure).message).toBe(
    'Disposable fixture command retention_restart timed out: EADDRINUSE',
  );
  await fixture.close();
});

it('sanitizes command IPC errors', async () => {
  const startup = createInvestigationBrowserFixture();
  fixtureChild.emit('message', ready);
  const fixture = await startup;
  const failure = rejection(fixture.command({ action: 'retention_restart' }));
  fixtureChild.emit('message', { requestId: 1, error: raw });
  expect((await failure).message).toBe(
    'Disposable fixture command failed: EADDRINUSE',
  );
  await fixture.close();
});
