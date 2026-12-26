import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import mongoose from 'mongoose';

import { PipelineSecretModel } from '@/models/pipelineSecret';
import CoreModel from '@/models/singleNodeHotStorage';
import { type AgeSpawn, FixedAgeCli } from '@/pipelines/ageCli';
import type { LocalPipelineKeyStore } from '@/pipelines/keys';
import { setPipelineCryptoRuntimeForTests } from '@/pipelines/secrets';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import type { CoreStorage } from '@/services/singleNodeHotContract';
import {
  getCoreReadBinding,
  getCoreWriterBinding,
} from '@/services/singleNodeHotStorage';

jest.mock('@/models/singleNodeHotStorage', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}));
jest.mock('@/models/pipelineSecret', () => ({
  PipelineSecretModel: { findOne: jest.fn() },
}));
jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  createNativeClient: () => mockState.client,
}));

const mockState = {
  client: {
    query: jest.fn(),
    close: jest.fn().mockResolvedValue(undefined),
  },
};
const teamId = 'a'.repeat(24);
const installationId = 'a'.repeat(32);
const privatePath = '/var/lib/clicksec/keystore/fixture.key';
type Child = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: jest.Mock;
  input: Buffer[];
};

function fixture(): CoreStorage {
  return {
    contract: 'single-node-hot-v1',
    installationId,
    capabilityId: randomUUID(),
    teamId,
    revision: 1,
    phase: 'ready',
    database: `clicksec_${teamId}_${'b'.repeat(16)}`,
    databaseUuid: randomUUID(),
    host: 'http://ch-server:8123',
    endpoint: 'tcp://ch-server:9000',
    connectionId: 'b'.repeat(24),
    sourceIds: {
      logs: 'c'.repeat(24),
      traces: 'd'.repeat(24),
      metrics: 'e'.repeat(24),
      sessions: 'f'.repeat(24),
    },
    secretId: '1'.repeat(24),
    tables: managedHotTables.map(name => ({ name, uuid: randomUUID() })),
    policy: { version: 1, retentionSeconds: 60, holds: [] },
    history: [],
    audit: [],
  };
}

describe('concurrent supported core credential reads', () => {
  const originalEnv = {
    profile: process.env.CLICKSEC_SUPPORTED_PROFILE,
    contract: process.env.CLICKSEC_CORE_STORAGE_CONTRACT,
    installation: process.env.CLICKSEC_INSTALLATION_ID,
    bootstrap: process.env.CLICKSEC_CORE_BOOTSTRAP_PASSWORD,
  };
  let value: CoreStorage;
  let secret: {
    ciphertext: Buffer;
    keyId: string;
    version: number;
    owner: { kind: string; capabilityId: string };
  };
  let key: {
    kind: string;
    state: string;
    privatePath: string;
    revokedAt?: string;
  };
  let children: Child[];
  let completed: Set<Child>;
  let decrypted: Buffer[];
  let spawn: jest.Mock;
  let nativeRows: Array<Record<string, string>>;
  let inventory: jest.SpyInstance;

  const credentials = (letter = 'a') => ({
    reader: {
      username: `core_${value.capabilityId.replaceAll('-', '')}_reader`,
      password: letter.repeat(64),
    },
    writer: {
      username: `core_${value.capabilityId.replaceAll('-', '')}_writer`,
      password: letter.repeat(64),
    },
  });
  const turn = () => new Promise<void>(resolve => setImmediate(resolve));
  async function started(count = 1) {
    for (let i = 0; i < 40 && children.length < count; i++) await turn();
    expect(children.length).toBeGreaterThanOrEqual(count);
    await turn();
  }
  function finish(failure = false) {
    for (const child of children) {
      if (completed.has(child)) continue;
      completed.add(child);
      const input = Buffer.concat(child.input).toString();
      child.stdout.end(
        failure ? undefined : JSON.stringify(credentials(input)),
      );
      child.emit('close', failure ? 1 : 0, null);
    }
  }

  beforeEach(() => {
    jest.mocked(CoreModel.findOne).mockClear();
    jest.mocked(PipelineSecretModel.findOne).mockClear();
    mockState.client.query.mockClear();
    value = fixture();
    secret = {
      ciphertext: Buffer.from('a'),
      keyId: randomUUID(),
      version: 1,
      owner: {
        kind: 'single-node-hot-credentials',
        capabilityId: value.capabilityId,
      },
    };
    key = { kind: 'recipient', state: 'active', privatePath };
    children = [];
    completed = new Set();
    decrypted = [];
    process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
    process.env.CLICKSEC_CORE_STORAGE_CONTRACT = 'single-node-hot-v1';
    process.env.CLICKSEC_INSTALLATION_ID = installationId;
    process.env.CLICKSEC_CORE_BOOTSTRAP_PASSWORD = 'a'.repeat(64);
    jest.mocked(CoreModel.findOne).mockImplementation(() => {
      const query = Object.assign(
        Promise.resolve({ value: structuredClone(value) }),
        {
          readConcern: jest.fn(),
        },
      );
      return { maxTimeMS: () => ({ lean: () => query }) } as never;
    });
    jest.mocked(PipelineSecretModel.findOne).mockImplementation(
      () =>
        ({
          select: () => ({
            maxTimeMS: () => ({
              exec: async () => ({
                ...secret,
                ciphertext: Buffer.from(secret.ciphertext),
              }),
            }),
          }),
        }) as never,
    );
    inventory = jest
      .spyOn(mongoose.connection, 'collection')
      .mockImplementation(() => ({ findOne: async () => null }) as never);
    nativeRows = value.tables.map(table => ({
      ...table,
      engine: 'MergeTree',
      create_table_query: 'CREATE TABLE fixture',
      type: 'DateTime64(9)',
      default_kind: 'MATERIALIZED',
      default_expression: 'now64(9)',
    }));
    mockState.client.query.mockImplementation(
      async ({ query }: { query: string }) => ({
        json: async () =>
          query.includes('system.databases')
            ? [{ uuid: value.databaseUuid, engine: 'Atomic' }]
            : nativeRows,
      }),
    );
    spawn = jest.fn(() => {
      const child: Child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: jest.fn(),
        input: [] as Buffer[],
      });
      child.stdin.on('data', bytes => child.input.push(Buffer.from(bytes)));
      child.kill.mockImplementation(() => {
        setImmediate(() => child.emit('close', null, 'SIGKILL'));
        return true;
      });
      children.push(child);
      return child;
    });
    const age = new FixedAgeCli({ spawn: spawn as AgeSpawn, detached: false });
    const decrypt = age.decrypt.bind(age);
    jest.spyOn(age, 'decrypt').mockImplementation(async (...args) => {
      const result = await decrypt(...args);
      decrypted.push(result);
      return result;
    });
    setPipelineCryptoRuntimeForTests({
      age,
      keys: {
        getKey: async () => ({ ...key }),
      } as unknown as LocalPipelineKeyStore,
    });
  });
  afterEach(async () => {
    finish();
    await turn();
    jest.restoreAllMocks();
    const names = {
      CLICKSEC_SUPPORTED_PROFILE: originalEnv.profile,
      CLICKSEC_CORE_STORAGE_CONTRACT: originalEnv.contract,
      CLICKSEC_INSTALLATION_ID: originalEnv.installation,
      CLICKSEC_CORE_BOOTSTRAP_PASSWORD: originalEnv.bootstrap,
    };
    for (const [name, prior] of Object.entries(names)) {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
  });

  test('32 validated readers and writers share only the pending exact credential decrypt', async () => {
    const operation = Promise.allSettled(
      Array.from({ length: 32 }, (_, index) =>
        index % 2 ? getCoreReadBinding(teamId) : getCoreWriterBinding(teamId),
      ),
    );
    await started();
    finish();
    const results = await operation;
    expect(results.every(result => result.status === 'fulfilled')).toBe(true);
    expect(children).toHaveLength(1);
    expect(CoreModel.findOne).toHaveBeenCalledTimes(32);
    expect(mockState.client.query).toHaveBeenCalledTimes(64);
    expect(inventory).toHaveBeenCalledTimes(32 * 9);
    expect(decrypted).toHaveLength(1);
    expect(decrypted.every(buffer => buffer.every(byte => byte === 0))).toBe(
      true,
    );
  });

  test('completed plaintext is never reused by a subsequent request', async () => {
    const first = getCoreReadBinding(teamId);
    await started();
    finish();
    await first;
    const second = getCoreReadBinding(teamId);
    await started(2);
    finish();
    await second;
    expect(children).toHaveLength(2);
    expect(decrypted.every(buffer => buffer.every(byte => byte === 0))).toBe(
      true,
    );
  });

  test('different ciphertext cannot join even without a wrapping version change', async () => {
    const first = getCoreReadBinding(teamId);
    await started();
    secret = { ...secret, ciphertext: Buffer.from('b') };
    const second = getCoreReadBinding(teamId);
    await started(2);
    finish();
    expect((await first).password).toBe('a'.repeat(64));
    expect((await second).password).toBe('b'.repeat(64));
  });

  test.each(['wrapping version', 'key identity', 'key path'])(
    '%s changes cannot join an older pending decrypt',
    async change => {
      const first = getCoreReadBinding(teamId);
      await started();
      if (change === 'wrapping version') secret.version += 1;
      if (change === 'key identity') secret.keyId = randomUUID();
      if (change === 'key path')
        key.privatePath = '/var/lib/clicksec/keystore/second.key';
      const second = getCoreReadBinding(teamId);
      await started(2);
      finish();
      await expect(first).resolves.toMatchObject({ teamId });
      await expect(second).resolves.toMatchObject({ teamId });
    },
  );

  test('bounds distinct pending decrypts while admitting an identical follower', async () => {
    const originals: Array<ReturnType<typeof getCoreReadBinding>> = [];
    for (let version = 1; version <= 4; version++) {
      secret.version = version;
      originals.push(getCoreReadBinding(teamId));
      await started(version);
    }
    secret.version = 5;
    await expect(getCoreReadBinding(teamId)).rejects.toThrow(
      'could not be verified',
    );
    secret.version = 1;
    const follower = getCoreReadBinding(teamId);
    await turn();
    expect(children).toHaveLength(4);
    finish();
    await expect(Promise.all([...originals, follower])).resolves.toHaveLength(
      5,
    );
    expect(children).toHaveLength(4);
  });

  test('a revoked key refuses even while an identical credential is in flight', async () => {
    const first = getCoreReadBinding(teamId);
    await started();
    key.revokedAt = new Date().toISOString();
    await expect(getCoreReadBinding(teamId)).rejects.toThrow(
      'could not be verified',
    );
    expect(children).toHaveLength(1);
    finish();
    await first;
  });

  test('foreign secret ownership refuses before joining another validated request', async () => {
    const first = getCoreReadBinding(teamId);
    await started();
    secret.owner.capabilityId = randomUUID();
    await expect(getCoreReadBinding(teamId)).rejects.toThrow(
      'could not be verified',
    );
    expect(children).toHaveLength(1);
    finish();
    await first;
  });

  test('changed physical identity is checked separately on every caller', async () => {
    const first = getCoreReadBinding(teamId);
    await started();
    nativeRows[0].uuid = randomUUID();
    await expect(getCoreReadBinding(teamId)).rejects.toThrow(
      'could not be verified',
    );
    expect(children).toHaveLength(1);
    finish();
    await first;
  });

  test('shared decrypt failures refuse every waiter and do not poison the next attempt', async () => {
    const operation = Promise.allSettled(
      Array.from({ length: 8 }, () => getCoreReadBinding(teamId)),
    );
    await started();
    finish(true);
    const outcomes = await operation;
    expect(outcomes.every(result => result.status === 'rejected')).toBe(true);
    expect(children).toHaveLength(1);
    const next = getCoreReadBinding(teamId);
    await started(2);
    finish();
    await expect(next).resolves.toMatchObject({ teamId });
  });
});
