import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  loadColdAlertModules,
  replaceNotificationStorage,
} from '@/testSupport/coldAlertTask';

// Keep configuration, cron entrypoint, task, provider and crypto loader real.
jest.mock('cron', () => ({ CronJob: { from: jest.fn() } }));
jest.mock('@/models', () => ({
  ...jest.requireActual('@/models'),
  connectDB: jest.fn(),
  mongooseConnection: { close: jest.fn() },
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));
jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  ClickhouseClient: jest.fn(),
}));
jest.mock('@/services/clicksecManagedReadBinding', () => ({
  getClicksecManagedReadBinding: jest.fn(async () => undefined),
}));

jest.retryTimes(0);

loadColdAlertModules();

let parent: string;
let priorArgv: string[];
let priorEnv: NodeJS.ProcessEnv;

beforeEach(async () => {
  jest.clearAllMocks();
  priorArgv = process.argv;
  priorEnv = process.env;
  process.env = { ...priorEnv };
  parent = await fs.mkdtemp(path.join(tmpdir(), 'cold-alert-compat-'));
});

// This is a hook, not a `finally` in the test, so that it also runs after a
// test that never finishes, and always before the next test starts.
afterEach(async () => {
  process.argv = priorArgv;
  process.env = priorEnv;
  jest.restoreAllMocks();
  await fs.rm(parent, { recursive: true, force: true });
});

it.each(
  ['full', 'single-node'].flatMap(profile =>
    ['blank', 'legacy', 'omitted'].flatMap(credential =>
      ['missing-root', 'empty-root'].map(fault => [profile, credential, fault]),
    ),
  ),
)(
  '%s / %s / %s preserves cold host-development behavior without age',
  async (profile, credential, fault) => {
    const root =
      fault === 'missing-root' ? path.join(parent, 'absent') : parent;
    process.argv = ['node', 'tasks/index.js', 'check-alerts'];
    process.env.NODE_ENV = 'development';
    process.env.CLICKSEC_SUPPORTED_PROFILE = profile === 'full' ? '' : profile;
    process.env.RUN_SCHEDULED_TASKS_EXTERNALLY = 'false';
    const spawn = jest.spyOn(childProcess, 'spawn').mockImplementation(() => {
      throw Object.assign(new Error('synthetic missing age'), {
        code: 'ENOENT',
      });
    });
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@/pipelines/ageCli', () => ({
        ...jest.requireActual('@/pipelines/ageCli'),
        PIPELINE_KEYSTORE_ROOT: root,
      }));
      const notifications = replaceNotificationStorage();
      const crypto = jest.requireActual<typeof import('@/pipelines/secrets')>(
        '@/pipelines/secrets',
      );
      const config = jest.requireActual<typeof import('@/config')>('@/config');
      expect(config.IS_DEV).toBe(true);
      // Server.start explicitly permits disabled crypto in host development.
      await crypto.initializePipelineCryptoRuntime({ disabled: true });
      expect(() => crypto.getPipelineCryptoRuntime()).toThrow(
        'PipelineCryptoUnavailable',
      );
      const { default: Connection } = jest.requireActual<
        typeof import('@/models/connection')
      >('@/models/connection');
      const { default: Provider } = jest.requireActual<
        typeof import('@/tasks/checkAlerts/providers/default')
      >('@/tasks/checkAlerts/providers/default');
      const connection = Connection.hydrate({
        _id: '507f1f77bcf86cd799439012',
        team: '507f1f77bcf86cd799439011',
        host: 'http://unit.invalid:8123',
        username: 'synthetic-reader',
        ...(credential === 'omitted'
          ? {}
          : {
              password: credential === 'blank' ? '' : 'synthetic-legacy',
              ...(credential === 'blank' ? { credentialRevision: 0 } : {}),
            }),
      });
      const tasks = jest
        .spyOn(Provider.prototype, 'getAlertTasks')
        .mockResolvedValue([{ conn: connection, alerts: [], now: new Date() }]);
      jest
        .spyOn(Provider.prototype, 'getWebhooks')
        .mockResolvedValue(new Map());
      jest
        .spyOn(Provider.prototype, 'closeInterruptedExecutions')
        .mockResolvedValue({ closed: 0 });
      jest
        .spyOn(Provider.prototype, 'removeUnusedSnapshots')
        .mockResolvedValue({ removed: 0, kept: 0 });
      jest.spyOn(process, 'on').mockReturnValue(process);
      jest.requireActual('@/tasks/index');
      const { CronJob } = jest.requireMock<typeof import('cron')>('cron');
      const tick = jest.mocked(CronJob.from).mock.calls[0]?.[0];
      expect(tick).toMatchObject({ start: true, waitForCompletion: true });
      if (typeof tick?.onTick !== 'function')
        throw new Error('Cron callback missing');
      await tick.onTick.call({} as never, () => undefined);
      const { ClickhouseClient } = jest.requireMock<
        typeof import('@hyperdx/common-utils/dist/clickhouse/node')
      >('@hyperdx/common-utils/dist/clickhouse/node');
      const { connectDB, mongooseConnection } =
        jest.requireMock<typeof import('@/models')>('@/models');
      const { default: logger } =
        jest.requireMock<typeof import('@/utils/logger')>('@/utils/logger');
      const refuses = profile === 'single-node';
      expect(connectDB).toHaveBeenCalledTimes(refuses ? 0 : 1);
      notifications.expectCalled(!refuses);
      expect(tasks).toHaveBeenCalledTimes(refuses ? 0 : 1);
      expect(ClickhouseClient).toHaveBeenCalledTimes(refuses ? 0 : 1);
      expect(logger.error).toHaveBeenCalledTimes(refuses ? 1 : 0);
      if (!refuses) {
        expect(ClickhouseClient).toHaveBeenCalledWith(
          expect.objectContaining({
            password: credential === 'legacy' ? 'synthetic-legacy' : '',
          }),
        );
        expect(mongooseConnection.close).toHaveBeenCalledTimes(1);
      }
      expect(() => crypto.getPipelineCryptoRuntime()).toThrow(
        'PipelineCryptoUnavailable',
      );
      expect(spawn).not.toHaveBeenCalled();
      expect(await fs.readdir(parent)).toEqual([]);
    });
  },
);
