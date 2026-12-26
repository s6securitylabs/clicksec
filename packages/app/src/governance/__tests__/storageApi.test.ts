import { StoragePolicySchema } from '@/governance/storageApi';

it('admits an explicit all-signal retention fence while refusing unknown signals', () => {
  const policy = {
    version: 2,
    hotRetentionDays: 30,
    archiveRetentionDays: 365,
    holds: [],
    mutation: {
      id: 'owned-job',
      action: 'expire',
      signal: 'all',
      actorId: 'owner',
      startedAt: '2026-10-06T12:00:00Z',
    },
  };
  expect(StoragePolicySchema.safeParse(policy).success).toBe(true);
  expect(
    StoragePolicySchema.safeParse({
      ...policy,
      mutation: { ...policy.mutation, signal: 'unreviewed' },
    }).success,
  ).toBe(false);
});
