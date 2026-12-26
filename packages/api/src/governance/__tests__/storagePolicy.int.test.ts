import mongoose from 'mongoose';

import {
  assertStorageAction,
  beginStorageMutation,
  createLegalHold,
  ensureStoragePolicy,
  finishStorageMutation,
} from '@/governance/storagePolicy';
import StoragePolicy from '@/models/storagePolicy';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const teamId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const otherTeamId = 'bbbbbbbbbbbbbbbbbbbbbbbb';

const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
  await StoragePolicy.init();
});
beforeEach(async () => {
  await StoragePolicy.deleteMany({});
  await ensureStoragePolicy(teamId);
});
afterAll(async () => {
  await StoragePolicy.deleteMany({});
  await mongoose.disconnect();
});

it('permits exactly one of competing hold and destructive admission', async () => {
  for (let i = 0; i < 10; i++) {
    await StoragePolicy.deleteMany({});
    await ensureStoragePolicy(teamId);
    const results = await Promise.allSettled([
      createLegalHold({ teamId, actorId: 'operator', reason: 'Investigation' }),
      beginStorageMutation({
        teamId,
        actorId: 'operator',
        signal: 'logs',
        action: 'expire',
      }),
    ]);
    expect(
      results.filter(result => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const stored = await StoragePolicy.findOne({ teamId }).orFail();
    expect(stored.holds.length > 0 && stored.mutation != null).toBe(false);
  }
});

it('does not let another tenant complete or bypass a mutation fence', async () => {
  await ensureStoragePolicy(otherTeamId);
  const admitted = await beginStorageMutation({
    teamId,
    actorId: 'operator',
    signal: 'metrics',
    action: 'delete',
  });
  await expect(
    finishStorageMutation(otherTeamId, admitted.mutation.id),
  ).rejects.toThrow();
  await expect(
    beginStorageMutation({
      teamId,
      actorId: 'operator',
      signal: 'traces',
      action: 'compact',
    }),
  ).rejects.toThrow();
  await finishStorageMutation(teamId, admitted.mutation.id);
  await expect(
    createLegalHold({ teamId, actorId: 'operator', reason: 'Preserve' }),
  ).resolves.toBeDefined();
});

it('keeps held copies readable and restorable while refusing original deletion', async () => {
  await createLegalHold({ teamId, actorId: 'operator', reason: 'All signals' });
  for (const signal of ['logs', 'traces', 'metrics'] as const) {
    for (const action of ['archive_publish', 'restore'] as const) {
      expect(
        (await assertStorageAction({ teamId, signal, action })).holdIds,
      ).toHaveLength(1);
    }
    await expect(
      beginStorageMutation({
        teamId,
        actorId: 'operator',
        signal,
        action: 'expire',
      }),
    ).rejects.toThrow();
  }
  await ensureStoragePolicy(otherTeamId);
  await expect(
    beginStorageMutation({
      teamId: otherTeamId,
      actorId: 'operator',
      signal: 'logs',
      action: 'expire',
    }),
  ).resolves.toBeDefined();
});
