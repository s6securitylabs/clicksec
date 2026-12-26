import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import mongoose from 'mongoose';

import { PipelineSecretModel } from '@/models/pipelineSecret';
import { LocalPipelineKeyStore } from '@/pipelines/keys';
import {
  destroyPipelineRecipientKey,
  previewPipelineRecipientLifecycle,
  type RecipientLifecycleGuard,
  type RecipientLifecyclePreview,
  revokePipelineRecipientKey,
  rotatePipelineRecipientKey,
  setPipelineCryptoRuntimeForTests,
} from '@/pipelines/secrets';

jest.mock('@/models/pipelineSecret', () => ({
  PipelineSecretModel: {
    findOne: jest.fn(),
    find: jest.fn(),
    updateOne: jest.fn(),
    countDocuments: jest.fn(),
    aggregate: jest.fn(),
  },
}));

type MemorySecret = {
  _id: mongoose.Types.ObjectId;
  team: mongoose.Types.ObjectId;
  name: string;
  keyId: string;
  version: number;
  ciphertext: Buffer;
};

const guardFor = (
  preview: RecipientLifecyclePreview,
): RecipientLifecycleGuard => ({
  version: 1,
  offline: true,
  actor: 'deployment-operator',
  reason: 'unit proof of offline recipient lifecycle',
  expectedActiveId: preview.active.id,
  expectedActiveFingerprint: preview.active.fingerprint,
  expectedTargetId: preview.target?.id ?? null,
  expectedTargetState: preview.target?.state ?? null,
  expectedTargetFingerprint: preview.target?.fingerprint ?? null,
  expectedCohortDigest: preview.cohort.digest,
  maxDurationMs: 30000,
});

const memoryRuntime = async () => {
  const rootDir = await mkdtemp(
    path.join(tmpdir(), 'clicksec-recipient-state-'),
  );
  let generated = 0;
  const keys = new LocalPipelineKeyStore({
    rootDir,
    generateAgeIdentity: async () => ({
      identity: Buffer.from('AGE-SECRET-KEY-1UNIT'),
      recipient: `age1unit-recipient-${++generated}`,
    }),
  });
  await keys.initialize();
  const active = await keys.getActiveRecipient();
  const team = new mongoose.Types.ObjectId();
  const rows: MemorySecret[] = ['first', 'second'].map(name => ({
    _id: new mongoose.Types.ObjectId(),
    team,
    name,
    keyId: active.id,
    version: 1,
    ciphertext: Buffer.from(name),
  }));
  const hooks: {
    loseCAS?: boolean;
    afterEncrypt?: () => void;
    rejectEncryptAt?: number;
  } = {};
  let encryptions = 0;
  const aggregate = {
    option: () => aggregate,
    exec: async () =>
      rows.slice(0, 1025).map(row => ({
        _id: row._id,
        team: row.team,
        name: row.name,
        keyId: row.keyId,
        version: row.version,
        ciphertextBytes: row.ciphertext.byteLength,
      })),
  };
  jest
    .mocked(PipelineSecretModel.aggregate)
    .mockReturnValue(
      aggregate as unknown as ReturnType<typeof PipelineSecretModel.aggregate>,
    );
  const matches = (row: MemorySecret, filter: Record<string, unknown>) =>
    String(row._id) === String(filter._id) &&
    String(row.team) === String(filter.team) &&
    row.keyId === filter.keyId &&
    row.version === filter.version;
  jest.mocked(PipelineSecretModel.findOne).mockImplementation(filter => {
    const query = {
      select: () => query,
      maxTimeMS: () => query,
      lean: () => query,
      exec: async () => {
        const row = rows.find(value => matches(value, filter ?? {}));
        return row === undefined
          ? null
          : { ...row, ciphertext: Buffer.from(row.ciphertext) };
      },
    };
    return query as unknown as ReturnType<typeof PipelineSecretModel.findOne>;
  });
  jest
    .mocked(PipelineSecretModel.updateOne)
    .mockImplementation((filter, update) => {
      const query = {
        exec: async () => {
          if (Array.isArray(update)) {
            throw new Error('unsupported aggregation unit update');
          }
          const row = rows.find(value => matches(value, filter ?? {}));
          if (row === undefined || hooks.loseCAS)
            return { acknowledged: true, modifiedCount: 0 };
          const changed = update?.$set;
          if (
            changed === undefined ||
            !Buffer.isBuffer(changed.ciphertext) ||
            typeof changed.keyId !== 'string'
          ) {
            throw new Error('invalid unit update');
          }
          row.ciphertext = Buffer.from(changed.ciphertext);
          row.keyId = changed.keyId;
          row.version += 1;
          return { acknowledged: true, modifiedCount: 1 };
        },
      };
      return query as unknown as ReturnType<
        typeof PipelineSecretModel.updateOne
      >;
    });
  const age = {
    decrypt: jest.fn(async (value: Buffer) => Buffer.from(value)),
    encrypt: jest.fn(async (value: Buffer) => {
      encryptions += 1;
      if (hooks.rejectEncryptAt === encryptions)
        throw new Error('lost crypto response');
      hooks.afterEncrypt?.();
      return Buffer.from(value);
    }),
  };
  setPipelineCryptoRuntimeForTests({ keys, age });
  return {
    keys,
    active,
    rows,
    hooks,
    age,
    rootDir,
    generated: () => generated,
  };
};

describe('guarded offline recipient lifecycle', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());
  it('refuses a stale active fingerprint before staging a key or writing ciphertext', async () => {
    const rootDir = await mkdtemp(
      path.join(tmpdir(), 'clicksec-recipient-lifecycle-'),
    );
    const keys = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity: async () => ({
        identity: Buffer.from('AGE-SECRET-KEY-1UNIT'),
        recipient: 'age1unit-recipient',
      }),
    });
    await keys.initialize();
    const active = await keys.getActiveRecipient();
    const emptyMemoryStore = { select: async () => null };
    jest
      .mocked(PipelineSecretModel.findOne)
      .mockReturnValue(
        emptyMemoryStore as unknown as ReturnType<
          typeof PipelineSecretModel.findOne
        >,
      );
    const stage = jest.spyOn(keys, 'stageRecipient');
    setPipelineCryptoRuntimeForTests({
      keys,
      age: {
        decrypt: async value => Buffer.from(value),
        encrypt: async value => Buffer.from(value),
      },
    });

    await expect(
      Reflect.apply(rotatePipelineRecipientKey, undefined, [
        {
          version: 1,
          offline: true,
          actor: 'deployment-operator',
          reason: 'rotate recipient after verified offline backup',
          expectedActiveId: active.id,
          expectedActiveFingerprint: `sha256:${'A'.repeat(43)}`,
          expectedTargetId: null,
          expectedTargetState: null,
          expectedTargetFingerprint: null,
          expectedCohortDigest: `sha256:${'B'.repeat(43)}`,
          maxDurationMs: 30000,
        },
      ]),
    ).rejects.toThrow('RecipientActiveFingerprintConflict');
    expect(stage).not.toHaveBeenCalled();
    expect(PipelineSecretModel.updateOne).not.toHaveBeenCalled();
  });

  it('previews fresh metadata without creating or changing a missing keystore', async () => {
    const rootDir = await mkdtemp(
      path.join(tmpdir(), 'clicksec-recipient-missing-'),
    );
    const generate = jest.fn(async () => ({
      identity: Buffer.alloc(0),
      recipient: 'unused',
    }));
    const keys = new LocalPipelineKeyStore({
      rootDir,
      generateAgeIdentity: generate,
    });
    await expect(keys.loadExistingReadOnly()).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readdir(rootDir)).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
  });

  it('binds a freshly loaded pending identity and refuses changed target expectations', async () => {
    const fixture = await memoryRuntime();
    const initial = await previewPipelineRecipientLifecycle('rotate');
    const secondStore = new LocalPipelineKeyStore({
      rootDir: fixture.rootDir,
      generateAgeIdentity: async () => ({
        identity: Buffer.from('UNIT'),
        recipient: 'age1other',
      }),
    });
    await secondStore.loadExistingReadOnly();
    const pending = await secondStore.stageRecipient();
    const refreshed = await previewPipelineRecipientLifecycle('rotate');
    expect(refreshed.target?.id).toBe(pending.id);
    await expect(
      rotatePipelineRecipientKey(guardFor(initial)),
    ).rejects.toMatchObject({
      code: 'RecipientTargetConflict',
      outcome: 'failed',
    });
    expect(PipelineSecretModel.updateOne).not.toHaveBeenCalled();
  });

  it('rewraps every owned row once and accounts for versions before activation', async () => {
    const fixture = await memoryRuntime();
    const preview = await previewPipelineRecipientLifecycle('rotate');
    expect(preview.cohort.count).toBe(2);
    await rotatePipelineRecipientKey(guardFor(preview));
    const active = await fixture.keys.getActiveRecipient();
    expect(active.id).not.toBe(fixture.active.id);
    expect(fixture.rows.map(row => [row.keyId, row.version])).toEqual([
      [active.id, 2],
      [active.id, 2],
    ]);
    expect((await fixture.keys.getKey(fixture.active.id)).state).toBe(
      'retired',
    );
    expect(PipelineSecretModel.updateOne).toHaveBeenCalledTimes(2);
    expect(PipelineSecretModel.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: expect.any(String),
        team: String(fixture.rows[0]?.team),
        keyId: fixture.active.id,
        version: 1,
      }),
      expect.any(Object),
      expect.objectContaining({ maxTimeMS: expect.any(Number) }),
    );
    expect(
      fixture.age.decrypt.mock.results.every(
        result => result.type === 'return',
      ),
    ).toBe(true);
    const decrypted = await fixture.age.decrypt.mock.results[0]?.value;
    if (decrypted === undefined) throw new Error('missing unit plaintext');
    expect(decrypted).toEqual(Buffer.alloc(decrypted.byteLength));
  });

  it('stops on a lost CAS without retry or activation and retains both keys', async () => {
    const fixture = await memoryRuntime();
    fixture.hooks.loseCAS = true;
    await expect(
      rotatePipelineRecipientKey(
        guardFor(await previewPipelineRecipientLifecycle('rotate')),
      ),
    ).rejects.toMatchObject({
      code: 'RecipientCASConflict',
      outcome: 'partial',
    });
    expect(PipelineSecretModel.updateOne).toHaveBeenCalledTimes(1);
    expect((await fixture.keys.getActiveRecipient()).id).toBe(
      fixture.active.id,
    );
    expect(await fixture.keys.getPendingRecipient()).not.toBeNull();
    expect(fixture.rows.every(row => row.version === 1)).toBe(true);
  });

  it('refuses activation when an extra row appears during rewrap', async () => {
    const fixture = await memoryRuntime();
    let added = false;
    fixture.hooks.afterEncrypt = () => {
      if (!added) {
        fixture.rows.push({
          _id: new mongoose.Types.ObjectId(),
          team: new mongoose.Types.ObjectId(),
          name: 'late',
          keyId: fixture.active.id,
          version: 1,
          ciphertext: Buffer.from('late'),
        });
        added = true;
      }
    };
    await expect(
      rotatePipelineRecipientKey(
        guardFor(await previewPipelineRecipientLifecycle('rotate')),
      ),
    ).rejects.toMatchObject({
      code: 'RecipientCohortConflict',
      outcome: 'partial',
    });
    expect((await fixture.keys.getActiveRecipient()).id).toBe(
      fixture.active.id,
    );
    expect(await fixture.keys.getPendingRecipient()).not.toBeNull();
  });

  it('resumes a partial rotation from a fresh cohort without rewrapping completed rows', async () => {
    const fixture = await memoryRuntime();
    fixture.hooks.rejectEncryptAt = 2;
    await expect(
      rotatePipelineRecipientKey(
        guardFor(await previewPipelineRecipientLifecycle('rotate')),
      ),
    ).rejects.toMatchObject({ outcome: 'unknown' });
    const pending = await fixture.keys.getPendingRecipient();
    expect(pending).not.toBeNull();
    expect(fixture.rows.filter(row => row.keyId === pending?.id)).toHaveLength(
      1,
    );
    fixture.hooks.rejectEncryptAt = undefined;
    await rotatePipelineRecipientKey(
      guardFor(await previewPipelineRecipientLifecycle('rotate')),
    );
    expect((await fixture.keys.getActiveRecipient()).id).toBe(pending?.id);
    expect(fixture.generated()).toBe(2);
    expect(fixture.rows.every(row => row.version === 2)).toBe(true);
    expect(PipelineSecretModel.updateOne).toHaveBeenCalledTimes(2);
  });

  it('rejects changed cohort and excessive ciphertext before staging', async () => {
    const fixture = await memoryRuntime();
    const preview = await previewPipelineRecipientLifecycle('rotate');
    const stage = jest.spyOn(fixture.keys, 'stageRecipient');
    const first = fixture.rows[0];
    if (first === undefined) throw new Error('missing unit row');
    first.version += 1;
    await expect(
      rotatePipelineRecipientKey(guardFor(preview)),
    ).rejects.toMatchObject({
      code: 'RecipientCohortConflict',
      outcome: 'failed',
    });
    first.ciphertext = Buffer.alloc(512 * 1024 + 1);
    await expect(
      previewPipelineRecipientLifecycle('rotate'),
    ).rejects.toMatchObject({ code: 'RecipientCohortLimit' });
    expect(stage).not.toHaveBeenCalled();
  });

  it('uses monotonic time to refuse writes and activation after crypto overruns', async () => {
    const fixture = await memoryRuntime();
    const preview = await previewPipelineRecipientLifecycle('rotate');
    let ticks = 0n;
    jest.spyOn(process.hrtime, 'bigint').mockImplementation(() => ticks);
    fixture.hooks.afterEncrypt = () => {
      ticks = 31000000000n;
    };
    await expect(
      rotatePipelineRecipientKey(guardFor(preview)),
    ).rejects.toMatchObject({
      code: 'RecipientDeadlineExceeded',
      outcome: 'partial',
    });
    expect(PipelineSecretModel.updateOne).not.toHaveBeenCalled();
    expect((await fixture.keys.getActiveRecipient()).id).toBe(
      fixture.active.id,
    );
    expect(await fixture.keys.getPendingRecipient()).not.toBeNull();
  });

  it('bounds the complete count and aggregate bytes without staging', async () => {
    const fixture = await memoryRuntime();
    const first = fixture.rows[0];
    if (first === undefined) throw new Error('missing unit row');
    fixture.rows.splice(
      0,
      fixture.rows.length,
      ...Array.from({ length: 1025 }, (_, index) => ({
        ...first,
        _id: new mongoose.Types.ObjectId(),
        name: String(index),
        ciphertext: Buffer.alloc(1),
      })),
    );
    await expect(
      previewPipelineRecipientLifecycle('rotate'),
    ).rejects.toMatchObject({ code: 'RecipientCohortLimit' });
    fixture.rows.splice(
      0,
      fixture.rows.length,
      ...Array.from({ length: 17 }, (_, index) => ({
        ...first,
        _id: new mongoose.Types.ObjectId(),
        name: String(index),
        ciphertext: Buffer.alloc(512 * 1024),
      })),
    );
    await expect(
      previewPipelineRecipientLifecycle('rotate'),
    ).rejects.toMatchObject({ code: 'RecipientCohortLimit' });
    expect(await fixture.keys.getPendingRecipient()).toBeNull();
  });

  it('rejects omitted offline confirmation and unknown guard fields before effects', async () => {
    const fixture = await memoryRuntime();
    const guard = guardFor(await previewPipelineRecipientLifecycle('rotate'));
    await expect(
      Reflect.apply(rotatePipelineRecipientKey, undefined, [
        { ...guard, offline: false },
      ]),
    ).rejects.toMatchObject({
      code: 'RecipientGuardInvalid',
      outcome: 'failed',
    });
    await expect(
      Reflect.apply(rotatePipelineRecipientKey, undefined, [
        { ...guard, bypass: true },
      ]),
    ).rejects.toMatchObject({
      code: 'RecipientGuardInvalid',
      outcome: 'failed',
    });
    expect(await fixture.keys.getPendingRecipient()).toBeNull();
    expect(PipelineSecretModel.updateOne).not.toHaveBeenCalled();
  });

  it('requires zero references and exact retired/revoked targets for destructive operations', async () => {
    const fixture = await memoryRuntime();
    const pending = await fixture.keys.stageRecipient();
    await fixture.keys.activateRecipient(pending.id);
    const referenced = await previewPipelineRecipientLifecycle(
      'revoke',
      fixture.active.id,
    );
    await expect(
      revokePipelineRecipientKey(fixture.active.id, guardFor(referenced)),
    ).rejects.toMatchObject({
      code: 'RecipientStillReferenced',
      outcome: 'failed',
    });
    fixture.rows.splice(0);
    const revocation = await previewPipelineRecipientLifecycle(
      'revoke',
      fixture.active.id,
    );
    await revokePipelineRecipientKey(fixture.active.id, guardFor(revocation));
    const destruction = await previewPipelineRecipientLifecycle(
      'destroy',
      fixture.active.id,
    );
    await expect(
      destroyPipelineRecipientKey(fixture.active.id, {
        ...guardFor(destruction),
        expectedTargetState: 'retired',
      }),
    ).rejects.toMatchObject({ code: 'RecipientTargetConflict' });
    await destroyPipelineRecipientKey(fixture.active.id, guardFor(destruction));
    await expect(fixture.keys.getKey(fixture.active.id)).rejects.toThrow(
      'KeyLifecycleError',
    );
    expect((await fixture.keys.getActiveRecipient()).id).toBe(pending.id);
  });
});
