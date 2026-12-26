import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  loadColdAlertModules,
  replaceNotificationStorage,
} from '@/testSupport/coldAlertTask';

// Only external boundaries are replaced: the entrypoint, task, default provider,
// credential resolver, runtime singleton and read-only keystore loader are real.
jest.mock('cron', () => ({ CronJob: { from: jest.fn() } }));
jest.mock('@/config', () => ({ RUN_SCHEDULED_TASKS_EXTERNALLY: false }));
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

const recipientId = '11111111-1111-4111-8111-111111111111';
const signerId = '22222222-2222-4222-8222-222222222222';
let root: string;
let priorArgv: string[];
let priorProfile: string | undefined;

async function snapshot() {
  return Promise.all(
    (await readdir(root)).sort().map(async name => ({
      name,
      mode: (await lstat(path.join(root, name))).mode & 0o777,
      modified: (await lstat(path.join(root, name))).mtimeMs,
      digest: createHash('sha256')
        .update(await readFile(path.join(root, name)))
        .digest('hex'),
    })),
  );
}

beforeEach(async () => {
  jest.clearAllMocks();
  root = await mkdtemp(path.join(tmpdir(), 'clicksec-cold-alert-unit-'));
  priorArgv = process.argv;
  priorProfile = process.env.CLICKSEC_SUPPORTED_PROFILE;
  delete process.env.CLICKSEC_SUPPORTED_PROFILE;
  process.argv = ['node', 'tasks/index.js', 'check-alerts'];
  const keys = [recipientId, signerId].map((id, index) => ({
    id,
    kind: index === 0 ? 'recipient' : 'signer',
    state: 'active',
    fingerprint: 'synthetic-unit-only',
    createdAt: '2026-10-19T00:00:00.000Z',
    privateFile: `${id}.key`,
    publicFile: `${id}.pub`,
  }));
  await writeFile(
    path.join(root, 'manifest.json'),
    JSON.stringify({ version: 1, keys }),
    { mode: 0o600 },
  );
  for (const key of keys) {
    await writeFile(path.join(root, key.privateFile), 'synthetic unit key', {
      mode: 0o600,
    });
    await writeFile(path.join(root, key.publicFile), 'synthetic unit public', {
      mode: 0o644,
    });
    // Fixture permissions must match the loader contract even with umask 0077.
    await chmod(path.join(root, key.publicFile), 0o644);
  }
});

afterEach(async () => {
  process.argv = priorArgv;
  if (priorProfile === undefined) delete process.env.CLICKSEC_SUPPORTED_PROFILE;
  else process.env.CLICKSEC_SUPPORTED_PROFILE = priorProfile;
  jest.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function coldTick(
  options: {
    failure?: 'startup' | 'credential';
    credential?:
      | 'encrypted'
      | 'legacy'
      | 'blank'
      | 'wrong-owner'
      | 'wrong-revision';
    decryptFailure?: boolean;
    missingAge?: boolean;
    missingRoot?: boolean;
    extraLegacyBatch?: boolean;
    task?: 'ping-pong';
  } = {},
) {
  const before = await snapshot();
  await jest.isolateModulesAsync(async () => {
    jest.doMock('@/pipelines/ageCli', () => ({
      PIPELINE_KEYSTORE_ROOT: options.missingRoot
        ? path.join(root, 'absent')
        : root,
      FixedAgeCli: jest.fn(() => ({
        generateIdentity: jest.fn(() => {
          throw new Error('Key creation is forbidden');
        }),
        decrypt: jest.fn(async (ciphertext: Buffer) => {
          expect(ciphertext.toString()).toBe('synthetic encrypted credential');
          if (options.missingAge)
            throw Object.assign(new Error('synthetic missing age'), {
              code: 'ENOENT',
            });
          if (options.decryptFailure) throw new Error('private age failure');
          return Buffer.from('synthetic-decrypted-password');
        }),
      })),
    }));
    const notifications = replaceNotificationStorage();
    const crypto = jest.requireActual<typeof import('@/pipelines/secrets')>(
      '@/pipelines/secrets',
    );
    expect(() => crypto.getPipelineCryptoRuntime()).toThrow(
      'PipelineCryptoUnavailable',
    );
    const { default: Connection } = jest.requireActual<
      typeof import('@/models/connection')
    >('@/models/connection');
    const { PipelineSecretModel } = jest.requireActual<
      typeof import('@/models/pipelineSecret')
    >('@/models/pipelineSecret');
    const { default: Provider } = jest.requireActual<
      typeof import('@/tasks/checkAlerts/providers/default')
    >('@/tasks/checkAlerts/providers/default');
    const { ClickhouseClient } = jest.requireMock<
      typeof import('@hyperdx/common-utils/dist/clickhouse/node')
    >('@hyperdx/common-utils/dist/clickhouse/node');
    const { CronJob } = jest.requireMock<typeof import('cron')>('cron');
    const { default: logger } =
      jest.requireMock<typeof import('@/utils/logger')>('@/utils/logger');
    const connection = Connection.hydrate({
      _id: '507f1f77bcf86cd799439012',
      team: '507f1f77bcf86cd799439011',
      host: 'http://unit.invalid:8123',
      username: 'synthetic-reader',
      password: 'must-not-fall-back',
      passwordSecret: '507f1f77bcf86cd799439013',
      credentialRevision: 1,
    });
    if (options.credential === 'legacy' || options.credential === 'blank') {
      connection.passwordSecret = undefined;
      connection.credentialRevision = undefined;
      connection.password =
        options.credential === 'legacy' ? 'synthetic-legacy' : '';
    }
    if (options.task) process.argv[2] = options.task;
    const secret = {
      _id: connection.passwordSecret,
      team: connection.team,
      owner: {
        kind: 'connection-password',
        connectionId:
          options.credential === 'wrong-owner'
            ? '507f1f77bcf86cd799439099'
            : connection._id,
        credentialRevision: options.credential === 'wrong-revision' ? 2 : 1,
      },
      keyId: recipientId,
      version: 1,
      ciphertext: Buffer.from('synthetic encrypted credential'),
    };
    jest.spyOn(PipelineSecretModel, 'findOne').mockReturnValue({
      select: () => ({ maxTimeMS: () => ({ exec: async () => secret }) }),
    } as unknown as ReturnType<typeof PipelineSecretModel.findOne>);
    const batches = [{ conn: connection, alerts: [], now: new Date() }];
    if (options.extraLegacyBatch) {
      batches.push({
        conn: Connection.hydrate({
          _id: '507f1f77bcf86cd799439014',
          team: connection.team,
          host: connection.host,
          username: connection.username,
          password: 'independent-legacy-password',
        }),
        alerts: [],
        now: new Date(),
      });
    }
    jest.spyOn(Provider.prototype, 'getAlertTasks').mockResolvedValue(batches);
    jest.spyOn(Provider.prototype, 'getWebhooks').mockResolvedValue(new Map());
    jest
      .spyOn(Provider.prototype, 'closeInterruptedExecutions')
      .mockResolvedValue({ closed: 0 });
    jest
      .spyOn(Provider.prototype, 'removeUnusedSnapshots')
      .mockResolvedValue({ removed: 0, kept: 0 });
    jest.spyOn(process, 'on').mockReturnValue(process);
    jest.requireActual<typeof import('@/tasks/index')>('@/tasks/index');
    const cronOptions = jest.mocked(CronJob.from).mock.calls[0]?.[0];
    expect(cronOptions).toMatchObject({ start: true, waitForCompletion: true });
    if (typeof cronOptions?.onTick !== 'function')
      throw new Error('Cron callback missing');
    await cronOptions.onTick.call({} as never, () => undefined);
    const { connectDB, mongooseConnection } =
      jest.requireMock<typeof import('@/models')>('@/models');
    notifications.expectCalled(
      options.failure !== 'startup' && options.task == null,
    );
    if (options.failure) {
      expect(ClickhouseClient).toHaveBeenCalledTimes(
        options.extraLegacyBatch ? 1 : 0,
      );
      if (options.extraLegacyBatch) {
        expect(ClickhouseClient).toHaveBeenCalledWith(
          expect.objectContaining({
            password: 'independent-legacy-password',
          }),
        );
      }
      expect(logger.error).toHaveBeenCalledTimes(1);
      if (options.failure === 'startup') {
        expect(connectDB).not.toHaveBeenCalled();
        expect(() => crypto.getPipelineCryptoRuntime()).toThrow(
          'PipelineCryptoUnavailable',
        );
      } else {
        expect(connectDB).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith(
          expect.objectContaining({
            error: expect.objectContaining({
              code: 'ConnectionCredentialUnavailable',
            }),
          }),
          'Failed to process alert batch, skipping its alerts for this cycle',
        );
        expect(mongooseConnection.close).toHaveBeenCalledTimes(1);
        expect(
          JSON.stringify(jest.mocked(logger.error).mock.calls),
        ).not.toContain('private age failure');
        expect(
          JSON.stringify(jest.mocked(logger.error).mock.calls),
        ).not.toContain(root);
      }
    } else {
      expect(logger.error).not.toHaveBeenCalled();
      if (options.task) {
        expect(ClickhouseClient).not.toHaveBeenCalled();
        expect(() => crypto.getPipelineCryptoRuntime()).toThrow(
          'PipelineCryptoUnavailable',
        );
      } else {
        expect(ClickhouseClient).toHaveBeenCalledWith(
          expect.objectContaining({
            password:
              options.credential === 'legacy'
                ? 'synthetic-legacy'
                : options.credential === 'blank'
                  ? ''
                  : 'synthetic-decrypted-password',
          }),
        );
        expect(mongooseConnection.close).toHaveBeenCalledTimes(1);
        if (options.credential === 'legacy' || options.credential === 'blank') {
          expect(() => crypto.getPipelineCryptoRuntime()).toThrow(
            'PipelineCryptoUnavailable',
          );
        }
      }
    }
    const { FixedAgeCli } =
      jest.requireMock<typeof import('@/pipelines/ageCli')>(
        '@/pipelines/ageCli',
      );
    for (const instance of jest.mocked(FixedAgeCli).mock.results) {
      expect(instance.value.generateIdentity).not.toHaveBeenCalled();
    }
  });
  expect(await snapshot()).toEqual(before);
}

it('decrypts an encrypted connection on the first full-profile scheduled tick', () =>
  coldTick());

it('preserves single-node scheduled crypto initialization', async () => {
  process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
  await coldTick();
});

it.each(
  ['full', 'single-node'].flatMap(profile =>
    [
      'missing-manifest',
      'invalid-manifest',
      'missing-key',
      'unsafe-permissions',
    ].map(fault => [profile, fault]),
  ),
)(
  '%s refuses %s without creating or repairing keys',
  async (profile, fault) => {
    if (profile === 'single-node')
      process.env.CLICKSEC_SUPPORTED_PROFILE = profile;
    if (fault === 'missing-manifest')
      await rm(path.join(root, 'manifest.json'));
    if (fault === 'invalid-manifest')
      await writeFile(path.join(root, 'manifest.json'), '{}');
    if (fault === 'missing-key')
      await rm(path.join(root, `${recipientId}.key`));
    if (fault === 'unsafe-permissions')
      await chmod(path.join(root, `${recipientId}.key`), 0o644);
    await coldTick({
      failure: profile === 'single-node' ? 'startup' : 'credential',
    });
  },
);

it.each(['wrong-owner', 'wrong-revision'] as const)(
  'refuses a %s secret without using the legacy password',
  credential => coldTick({ credential, failure: 'credential' }),
);

it('refuses a decryption failure without leaking details or falling back', () =>
  coldTick({ decryptFailure: true, failure: 'credential' }));

it('refuses encrypted credentials without age rather than using plaintext', () =>
  coldTick({ missingAge: true, failure: 'credential' }));

it('refuses encrypted credentials with an absent keystore without fallback', () =>
  coldTick({ missingRoot: true, failure: 'credential' }));

it('an unavailable encrypted credential does not suppress an independent legacy batch', async () => {
  await rm(path.join(root, 'manifest.json'));
  await coldTick({ failure: 'credential', extraLegacyBatch: true });
});

it.each(['legacy', 'blank'] as const)(
  'preserves %s connection credentials',
  credential => coldTick({ credential }),
);

it('does not add a keystore requirement to full-profile ping-pong', async () => {
  await rm(path.join(root, 'manifest.json'));
  await coldTick({ task: 'ping-pong' });
});
