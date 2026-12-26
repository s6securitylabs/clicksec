import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import {
  claimArchiveExpiryJob,
  completeArchiveExpiryJob,
  journalArchiveExpiryStep,
  recordArchiveExpiryStep,
} from '@/governance/archiveExpiryJobStore';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const teamId = new mongoose.Types.ObjectId().toString();
const pipelineId = new mongoose.Types.ObjectId().toString();
const actorId = new mongoose.Types.ObjectId().toString();
const manifestId = randomUUID();
const worker = randomUUID();
const other = randomUUID();
const objects = ['a', 'b'].map(key => ({
  key: `${deriveParquetOwnerPrefix({ teamId })}/exports/expiry/${key}.parquet`,
  versionId: `original-${key}`,
  etag: `"original-${key}"`,
  bytes: 4,
  checksum: 'e'.repeat(64),
}));
const manifest = {
  teamId,
  pipelineId,
  manifestId,
  manifestHash: 'a'.repeat(64),
  version: 'clicksec-parquet-manifest-v2',
  identityVersion: 'clicksec.event-id.v1',
  identityHash: 'b'.repeat(64),
  schemaHash: 'c'.repeat(64),
  rowCount: 1,
  totalBytes: 8,
  writeClosed: true,
  signal: 'logs',
  table: 'otel_logs',
  objects,
};
let jobId = '';
const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
  await Promise.all([
    StoragePolicy.init(),
    ArchiveExpiryJob.init(),
    LakeExportManifestModel.init(),
    PrivilegedAudit.init(),
  ]);
});
const cleanup = () =>
  Promise.all([
    StoragePolicy.deleteMany({ teamId }),
    ArchiveExpiryJob.deleteMany({ teamId }),
    PrivilegedAudit.deleteMany({ teamId }),
    LakeExportManifestModel.deleteMany({ team: teamId }),
  ]);
beforeEach(async () => {
  await cleanup();
  await ensureStoragePolicy(teamId);
  await LakeExportManifestModel.create({
    ...manifest,
    team: teamId,
    pipeline: pipelineId,
  });
  jobId = (
    await claimPreparedArchiveExpiryJob({
      teamId,
      actorId,
      role: 'owner',
      reason: 'Expire reviewed original archive',
      expectedVersion: 1,
      manifest,
      authority: {
        endpoint: 'https://archive.internal',
        bucket: 'originals',
        manifestHash: manifest.manifestHash,
        retentionDays: 365,
        observedAt: '2026-10-06T10:00:00Z',
        cutoff: '2025-10-06T10:00:00Z',
        objects,
      },
    })
  ).jobId;
});
afterAll(async () => {
  await cleanup();
  await mongoose.disconnect();
});

const leases = new Map<string, string>();
async function claim(id: string) {
  const claimed = await claimArchiveExpiryJob(teamId, jobId, id);
  if (claimed) leases.set(id, claimed.leaseToken);
  return claimed;
}
function lease(id: string) {
  const token = leases.get(id);
  if (!token) throw new Error('Owned claim token is missing');
  return token;
}

it('leases one worker, commits intent before each receipt, and finishes audit and fence atomically', async () => {
  expect(await claim(worker)).not.toBeNull();
  expect(await claim(other)).toBeNull();
  await expect(
    recordArchiveExpiryStep(teamId, jobId, worker, 0, lease(worker)),
  ).rejects.toThrow();
  for (const index of [0, 1]) {
    await journalArchiveExpiryStep(teamId, jobId, worker, index, lease(worker));
    expect(
      (await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail()).steps.at(
        index,
      )?.state,
    ).toBe('submitted');
    await recordArchiveExpiryStep(teamId, jobId, worker, index, lease(worker));
  }
  await completeArchiveExpiryJob(teamId, jobId, worker, lease(worker));
  const job = await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail();
  expect(job.status).toBe('complete');
  expect(job.completedAt).toBeInstanceOf(Date);
  expect(
    (await StoragePolicy.findOne({ teamId }).orFail()).mutation,
  ).toBeUndefined();
  expect((await StoragePolicy.findOne({ teamId }).orFail()).version).toBe(3);
  expect(
    await PrivilegedAudit.findOne({
      teamId,
      correlationId: job.correlationId,
    }).orFail(),
  ).toMatchObject({ outcome: 'allowed', statusCode: 200 });
});

it('preserves partial submitted work across an expired lease and rejects a stale worker receipt', async () => {
  await claim(worker);
  await journalArchiveExpiryStep(teamId, jobId, worker, 0, lease(worker));
  await expect(
    completeArchiveExpiryJob(teamId, jobId, worker, lease(worker)),
  ).rejects.toThrow();
  await ArchiveExpiryJob.updateOne(
    { teamId, jobId },
    { $set: { workerUntil: new Date(0) } },
  );
  expect(await claim(other)).not.toBeNull();
  await expect(
    recordArchiveExpiryStep(teamId, jobId, worker, 0, lease(worker)),
  ).rejects.toThrow();
  await recordArchiveExpiryStep(teamId, jobId, other, 0, lease(other));
  expect(
    (await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail()).steps[0]
      ?.state,
  ).toBe('complete');
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    jobId,
  );
});

it('refuses missing audit, changed policy or manifest authority and retains every unknown fence', async () => {
  await claim(worker);
  const job = await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail();
  const audit = await PrivilegedAudit.findOne({
    teamId,
    correlationId: job.correlationId,
  }).orFail();
  await PrivilegedAudit.deleteOne({ teamId, correlationId: job.correlationId });
  await expect(
    journalArchiveExpiryStep(teamId, jobId, worker, 0, lease(worker)),
  ).rejects.toThrow();
  await PrivilegedAudit.create(audit.toObject());
  await StoragePolicy.updateOne({ teamId }, { $inc: { version: 1 } });
  await expect(
    journalArchiveExpiryStep(teamId, jobId, worker, 0, lease(worker)),
  ).rejects.toThrow();
  await StoragePolicy.updateOne({ teamId }, { $inc: { version: -1 } });
  await LakeExportManifestModel.deleteOne({
    team: teamId,
    pipeline: pipelineId,
    manifestId,
  });
  await expect(
    journalArchiveExpiryStep(teamId, jobId, worker, 0, lease(worker)),
  ).rejects.toThrow();
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    jobId,
  );
  expect(
    (await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail()).steps.every(
      step => step.state === 'planned',
    ),
  ).toBe(true);
});

it('rolls back completion if its audit vanished and refuses duplicate or incomplete step inventories', async () => {
  await claim(worker);
  for (const index of [0, 1]) {
    await journalArchiveExpiryStep(teamId, jobId, worker, index, lease(worker));
    await recordArchiveExpiryStep(teamId, jobId, worker, index, lease(worker));
  }
  const job = await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail();
  const audit = await PrivilegedAudit.findOne({
    teamId,
    correlationId: job.correlationId,
  }).orFail();
  await PrivilegedAudit.deleteOne({ teamId, correlationId: job.correlationId });
  await expect(
    completeArchiveExpiryJob(teamId, jobId, worker, lease(worker)),
  ).rejects.toThrow();
  expect(
    (await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail()).status,
  ).toBe('running');
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    jobId,
  );
  await PrivilegedAudit.create(audit.toObject());
  await ArchiveExpiryJob.updateOne(
    { teamId, jobId },
    { $set: { 'steps.1.index': 0 } },
  );
  await expect(
    completeArchiveExpiryJob(teamId, jobId, worker, lease(worker)),
  ).rejects.toThrow();
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    jobId,
  );
});
