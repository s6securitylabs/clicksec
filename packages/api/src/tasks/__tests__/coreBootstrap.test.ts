let tick: () => Promise<void>;
let initialize: jest.Mock;
let execute: jest.Mock;
let dispose: jest.Mock;
let failures: jest.Mock;
let events: string[];
const originalArgv = process.argv;

beforeEach(() => {
  jest.resetModules();
  events = [];
  initialize = jest.fn(async () => {
    events.push('initialize');
  });
  execute = jest.fn(async () => {
    events.push('execute');
  });
  dispose = jest.fn(async () => {
    events.push('dispose');
  });
  failures = jest.fn();
  process.argv = ['node', 'task', 'check-alerts'];
  jest.spyOn(process, 'on').mockImplementation(() => process);
  jest.doMock('cron', () => ({
    CronJob: {
      from: ({ onTick }: { onTick: () => Promise<void> }) => {
        tick = onTick;
      },
    },
  }));
  jest.doMock('@/config', () => ({ RUN_SCHEDULED_TASKS_EXTERNALLY: false }));
  jest.doMock('@/pipelines/secrets', () => ({
    initializeExistingPipelineCryptoRuntime: initialize,
  }));
  jest.doMock('@/services/singleNodeHotContract', () => ({
    coreProfile: () => true,
  }));
  jest.doMock('@/tasks/checkAlerts', () => ({
    __esModule: true,
    default: class {
      name = () => 'check-alerts';
      execute = execute;
      asyncDispose = dispose;
    },
  }));
  for (const module of [
    '@/tasks/pingPongTask',
    '@/tasks/provisionDashboards',
  ]) {
    jest.doMock(module, () => ({ __esModule: true, default: class {} }));
  }
  jest.doMock('@/tasks/metrics', () => ({
    taskExecutionDurationGauge: new Map(),
    taskExecutionFailureCounter: new Map([['check-alerts', { add: failures }]]),
    taskExecutionSuccessCounter: new Map([
      ['check-alerts', { add: jest.fn() }],
    ]),
    timeExec: (run: unknown) => run,
  }));
  jest.doMock('../tracer', () => ({
    tasksTracer: {
      startActiveSpan: async (_name: string, run: (span: unknown) => unknown) =>
        run({ end: jest.fn() }),
    },
  }));
  jest.doMock('@/utils/logger', () => ({
    __esModule: true,
    default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  }));
});

afterEach(() => {
  process.argv = originalArgv;
  jest.restoreAllMocks();
});

test('the normal core cron awaits its original crypto state before executing the task', async () => {
  let release!: () => void;
  const ready = new Promise<void>(resolve => {
    release = resolve;
  });
  initialize.mockImplementationOnce(async () => {
    events.push('initialize');
    await ready;
    events.push('ready');
  });
  jest.requireActual('../index');
  const running = tick();
  expect(initialize).toHaveBeenCalledWith();
  expect(execute).not.toHaveBeenCalled();
  release();
  await running;
  expect(events).toEqual(['initialize', 'ready', 'execute', 'dispose']);
  expect(failures).not.toHaveBeenCalled();
});

test('a core cron with unavailable original crypto state fails without executing the task', async () => {
  initialize.mockRejectedValueOnce(new Error('PipelineCryptoUnavailable'));
  jest.requireActual('../index');
  await tick();
  expect(execute).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(failures).toHaveBeenCalledWith(1);
});

test('the noncore task keeps its existing execution behavior', async () => {
  jest.doMock('@/services/singleNodeHotContract', () => ({
    coreProfile: () => false,
  }));
  jest.requireActual('../index');
  await tick();
  expect(initialize).not.toHaveBeenCalled();
  expect(events).toEqual(['execute', 'dispose']);
});
