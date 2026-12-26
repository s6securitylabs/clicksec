import mongoose from 'mongoose';

import {
  releaseLegalHold,
  updateStorageRetention,
} from '@/governance/policyManagement';
import {
  beginStorageMutation,
  createLegalHold,
  ensureStoragePolicy,
} from '@/governance/storagePolicy';
import StoragePolicy from '@/models/storagePolicy';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const teamId = 'abcdabcdabcdabcdabcdabcd';
const foreign = 'dcbaabcdabcdabcdabcdabcd';
const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
});
beforeEach(async () => {
  await StoragePolicy.deleteMany({ teamId: { $in: [teamId, foreign] } });
  await Promise.all([
    ensureStoragePolicy(teamId),
    ensureStoragePolicy(foreign),
  ]);
});
afterAll(async () => {
  await StoragePolicy.deleteMany({ teamId: { $in: [teamId, foreign] } });
  await mongoose.disconnect();
});
it('serializes competing retention updates and preserves legal holds', async () => {
  const held = await createLegalHold({
    teamId,
    actorId: 'actor',
    reason: 'Retain original evidence',
  });
  const input = {
    teamId,
    actorId: 'actor',
    expectedVersion: held.policyVersion,
    hotRetentionDays: 7,
    archiveRetentionDays: 365,
  };
  const results = await Promise.allSettled([
    updateStorageRetention(input),
    updateStorageRetention({ ...input, hotRetentionDays: 14 }),
  ]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(
    1,
  );
  const policy = await StoragePolicy.findOne({ teamId }).orFail();
  expect(policy.holds.map(hold => hold.id)).toEqual([held.hold.id]);
  expect(policy.version).toBe(held.policyVersion + 1);
});
it('requires an exact current version and owning team to release a hold', async () => {
  const held = await createLegalHold({
    teamId,
    actorId: 'actor',
    reason: 'Preserve',
  });
  const input = {
    teamId,
    actorId: 'actor',
    holdId: held.hold.id,
    expectedVersion: held.policyVersion,
  };
  await expect(
    releaseLegalHold({ ...input, teamId: foreign }),
  ).rejects.toThrow();
  await expect(
    releaseLegalHold({ ...input, expectedVersion: held.policyVersion - 1 }),
  ).rejects.toThrow();
  await releaseLegalHold(input);
  expect((await StoragePolicy.findOne({ teamId }).orFail()).holds).toHaveLength(
    0,
  );
  await expect(releaseLegalHold(input)).rejects.toThrow();
});
it('refuses policy changes while a storage receipt requires reconciliation', async () => {
  const admitted = await beginStorageMutation({
    teamId,
    actorId: 'actor',
    signal: 'logs',
    action: 'expire',
  });
  await expect(
    updateStorageRetention({
      teamId,
      actorId: 'actor',
      expectedVersion: admitted.policyVersion,
      hotRetentionDays: 1,
      archiveRetentionDays: 1,
    }),
  ).rejects.toThrow();
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    admitted.mutation.id,
  );
});

it('adds a hold only against the exact policy version reviewed by its actor', async () => {
  const input = {
    teamId,
    actorId: 'actor',
    reason: 'Preserve reviewed storage policy',
    expectedVersion: 1,
  };
  const held = await createLegalHold(input);
  expect(held.policyVersion).toBe(2);
  await expect(createLegalHold(input)).rejects.toThrow();
  const foreignInput = { ...input, teamId: foreign, expectedVersion: 2 };
  await expect(createLegalHold(foreignInput)).rejects.toThrow();
  expect(
    (await StoragePolicy.findOne({ teamId: foreign }).orFail()).holds,
  ).toHaveLength(0);
  expect((await StoragePolicy.findOne({ teamId }).orFail()).holds).toHaveLength(
    1,
  );
});
