import mongoose from 'mongoose';

import {
  assertStorageAction,
  beginStorageMutation,
  createLegalHold,
} from '@/governance/storagePolicy';
import StoragePolicy from '@/models/storagePolicy';

jest.mock('@/models/storagePolicy', () => ({
  __esModule: true,
  default: { findOne: jest.fn(), findOneAndUpdate: jest.fn() },
}));

const findOne = jest.mocked(StoragePolicy.findOne);
const update = jest.mocked(StoragePolicy.findOneAndUpdate);
const teamId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const ActualPolicy = jest.requireActual<
  typeof import('@/models/storagePolicy')
>('@/models/storagePolicy').default;
const policy = new ActualPolicy({
  teamId,
  version: 2,
  hotRetentionDays: 30,
  archiveRetentionDays: 365,
  holds: [
    {
      id: 'hold-1',
      reason: 'Investigation',
      createdBy: 'actor',
      createdAt: new Date(),
    },
  ],
});

const client = new mongoose.mongo.MongoClient('mongodb://127.0.0.1:1');
beforeEach(() => {
  jest.resetAllMocks();
  const session = client.startSession();
  jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
  // These unit cases test rejected CAS predicates. Transactions are proved
  // separately against the actual owned replica-set integration fixture.
  jest.spyOn(session, 'withTransaction').mockImplementation(async callback => {
    await callback(session);
    return undefined;
  });
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => client.close());

it.each(['archive_publish', 'restore'] as const)(
  'retains held evidence during %s',
  async action => {
    findOne.mockResolvedValue(policy);
    await expect(
      assertStorageAction({ teamId, signal: 'logs', action }),
    ).resolves.toEqual({
      policyVersion: 2,
      holdIds: ['hold-1'],
      hotRetentionDays: 30,
      archiveRetentionDays: 365,
    });
    expect(findOne).toHaveBeenCalledWith({ teamId });
  },
);

it.each(['delete', 'compact', 'expire'] as const)(
  'blocks held originals from %s for every signal',
  async action => {
    findOne.mockResolvedValue(policy);
    for (const signal of ['logs', 'traces', 'metrics'] as const) {
      await expect(
        assertStorageAction({ teamId, signal, action }),
      ).rejects.toThrow('legal hold');
    }
  },
);

it('fails closed when policy storage fails', async () => {
  findOne.mockRejectedValue(new Error('Mongo unavailable'));
  await expect(
    assertStorageAction({ teamId, signal: 'logs', action: 'restore' }),
  ).rejects.toThrow('Mongo unavailable');
});

it('creates holds only when no destructive operation is in flight', async () => {
  update.mockResolvedValue(null);
  await expect(
    createLegalHold({ teamId, actorId: 'actor', reason: 'Preserve evidence' }),
  ).rejects.toThrow('storage operation');
  expect(update).toHaveBeenLastCalledWith(
    expect.objectContaining({ teamId, mutation: { $exists: false } }),
    expect.objectContaining({ $push: { holds: expect.any(Object) } }),
    expect.objectContaining({ new: true }),
  );
});

it('reports a hold CAS refusal as a recoverable conflict', async () => {
  update.mockResolvedValue(null);
  await expect(
    createLegalHold({
      teamId,
      actorId: 'actor',
      reason: 'Preserve originals',
      expectedVersion: 1,
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
});

it('atomically excludes active holds and competing destructive operations', async () => {
  update.mockResolvedValue(null);
  await expect(
    beginStorageMutation({
      teamId,
      signal: 'logs',
      action: 'expire',
      actorId: 'actor',
    }),
  ).rejects.toThrow('held or busy');
  expect(update).toHaveBeenLastCalledWith(
    expect.objectContaining({
      teamId,
      'holds.0': { $exists: false },
      mutation: { $exists: false },
    }),
    expect.objectContaining({ $set: { mutation: expect.any(Object) } }),
    expect.objectContaining({ new: true }),
  );
});

it('rejects unknown tenant identities before touching storage', async () => {
  await expect(
    assertStorageAction({
      teamId: '../other',
      signal: 'logs',
      action: 'restore',
    }),
  ).rejects.toThrow();
  expect(findOne).not.toHaveBeenCalled();
});
