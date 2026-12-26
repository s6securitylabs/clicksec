import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import {
  foreignReplayTeam,
  preparedReplayArchiveExpiry,
  preparedReplayHotExpiry,
  prepareReplayMetadata,
  replayActorId,
  replayPipelineId,
  replayTeamId,
  startStorageReplay,
} from '@/governance/__tests__/storageReplayFixture';
import { claimPreparedArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import * as expiryPhysical from '@/governance/archiveExpiryPhysical';
import { runArchiveExpiryJob } from '@/governance/archiveExpiryWorker';
import { claimPreparedHotRetentionJob } from '@/governance/hotRetentionAdmission';
import {
  assertStorageAction,
  beginStorageMutation,
  createLegalHold,
  ensureStoragePolicy,
} from '@/governance/storagePolicy';
import * as lakeConfiguration from '@/lake/productionLakeReader';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import HotRetentionJob from '@/models/hotRetentionJob';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import Pipeline from '@/models/pipeline';
import Lifecycle from '@/models/pipelineLifecycleOperation';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

jest.retryTimes(0);
afterEach(() => jest.restoreAllMocks());
const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
  await Promise.all([
    StoragePolicy.init(),
    Lifecycle.init(),
    ArchiveExpiryJob.init(),
    HotRetentionJob.init(),
    LakeExportManifestModel.init(),
    PrivilegedAudit.init(),
  ]);
});
async function cleanup() {
  await Promise.all([
    StoragePolicy.deleteMany({
      teamId: { $in: [replayTeamId, foreignReplayTeam] },
    }),
    Pipeline.deleteMany({ team: replayTeamId }),
    Lifecycle.deleteMany({ team: replayTeamId }),
    LakeExportManifestModel.deleteMany({ team: replayTeamId }),
    ArchiveExpiryJob.deleteMany({ teamId: replayTeamId }),
    HotRetentionJob.deleteMany({ teamId: replayTeamId }),
    PrivilegedAudit.deleteMany({ teamId: replayTeamId }),
  ]);
}
beforeEach(async () => {
  await cleanup();
  await Promise.all([
    ensureStoragePolicy(replayTeamId),
    ensureStoragePolicy(foreignReplayTeam),
  ]);
  await prepareReplayMetadata();
});
afterAll(async () => {
  await cleanup();
  await mongoose.disconnect();
});
const mutate = (teamId = replayTeamId) =>
  beginStorageMutation({
    teamId,
    actorId: replayActorId,
    action: 'expire',
    signal: 'logs',
  });

it('refuses normal original restore admission after an audited expiry releases the shared policy fence', async () => {
  const prepared = preparedReplayArchiveExpiry();
  jest
    .spyOn(lakeConfiguration, 'productionLakeConfigurationFromEnvironment')
    .mockReturnValue({
      enabled: true,
      staleAfterMs: 60000,
      observationPrecisionMs: 15000,
      storageEndpoint: prepared.authority.endpoint,
      storageBucket: prepared.authority.bucket,
    });
  jest
    .spyOn(expiryPhysical, 'submitExactArchiveVersionExpiry')
    .mockResolvedValue(true);
  const job = await claimPreparedArchiveExpiryJob(prepared);
  await runArchiveExpiryJob(replayTeamId, job.jobId, randomUUID());
  expect(
    (await ArchiveExpiryJob.findOne({ teamId: replayTeamId }).orFail()).status,
  ).toBe('complete');
  expect(
    (await StoragePolicy.findOne({ teamId: replayTeamId }).orFail()).mutation,
  ).toBeUndefined();
  await expect(startStorageReplay('restore')).rejects.toMatchObject({
    statusCode: 409,
  });
  expect(await Lifecycle.countDocuments({ team: replayTeamId })).toBe(0);
});

it.each(['restore', 'replay'] as const)(
  'refuses %s while destructive authority is fenced, including delivery admission',
  async kind => {
    await mutate();
    await expect(startStorageReplay(kind)).rejects.toThrow('storage');
    await expect(
      assertStorageAction({
        teamId: replayTeamId,
        signal: 'logs',
        action: 'restore',
      }),
    ).rejects.toThrow('storage');
    expect(await Lifecycle.countDocuments({ team: replayTeamId })).toBe(0);
  },
);

it.each(['restore', 'replay'] as const)(
  'refuses generic, hot and original archive deletion during an active %s',
  async kind => {
    await startStorageReplay(kind);
    for (const action of [
      mutate,
      () => claimPreparedHotRetentionJob(preparedReplayHotExpiry()),
      () => claimPreparedArchiveExpiryJob(preparedReplayArchiveExpiry()),
    ])
      await expect(action()).rejects.toThrow();
    expect(await HotRetentionJob.countDocuments({ teamId: replayTeamId })).toBe(
      0,
    );
    expect(
      await ArchiveExpiryJob.countDocuments({ teamId: replayTeamId }),
    ).toBe(0);
    expect(
      (await StoragePolicy.findOne({ teamId: replayTeamId }).orFail()).mutation,
    ).toBeUndefined();
    await expect(mutate(foreignReplayTeam)).resolves.toBeDefined();
  },
);

it('serializes actual competing restore and destructive admissions without both succeeding', async () => {
  for (let attempt = 0; attempt < 10; attempt++) {
    await Lifecycle.deleteMany({ team: replayTeamId });
    await StoragePolicy.deleteMany({ teamId: replayTeamId });
    await ensureStoragePolicy(replayTeamId);
    const results = await Promise.allSettled([
      startStorageReplay('restore'),
      mutate(),
    ]);
    expect(
      results.filter(result => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const policy = await StoragePolicy.findOne({
      teamId: replayTeamId,
    }).orFail();
    expect(
      policy.mutation != null &&
        (await Lifecycle.exists({ team: replayTeamId, active: true })) != null,
    ).toBe(false);
  }
});

it('allows additive restore under a legal hold', async () => {
  await createLegalHold({
    teamId: replayTeamId,
    actorId: replayActorId,
    reason: 'Preserve all originals',
  });
  await expect(startStorageReplay('restore')).resolves.toMatchObject({
    created: true,
  });
});

it('protects unresolved replay past its deadline without a legal hold', async () => {
  const { operation } = await startStorageReplay('restore');
  await Lifecycle.updateOne(
    { _id: operation._id },
    {
      $set: { state: 'reconciliation_required', originalDeadline: new Date(0) },
    },
  );
  await expect(mutate()).rejects.toThrow();
  expect(
    await Lifecycle.findOne({
      team: replayTeamId,
      pipeline: replayPipelineId,
    }).orFail(),
  ).toMatchObject({ active: true, state: 'reconciliation_required' });
});
