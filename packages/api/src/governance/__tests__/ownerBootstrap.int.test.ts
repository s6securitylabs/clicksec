import mongoose from 'mongoose';

import * as audit from '@/governance/audit';
import {
  applyOwnerBootstrap,
  previewOwnerBootstrap,
} from '@/governance/ownerBootstrap';
import PrivilegedAudit from '@/models/privilegedAudit';
import Team from '@/models/team';
import User from '@/models/user';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const teams: string[] = [];
const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
});
afterAll(async () => {
  await Promise.all([
    PrivilegedAudit.deleteMany({ teamId: { $in: teams } }),
    User.deleteMany({ team: { $in: teams } }),
    Team.deleteMany({ _id: { $in: teams } }),
  ]);
  await mongoose.disconnect();
});
async function fixture() {
  const team = await Team.create({ name: 'Explicit owner bootstrap fixture' });
  teams.push(team.id);
  const user = await User.create({
    team: team.id,
    role: 'analyst',
    email: `${new mongoose.Types.ObjectId()}@example.test`,
  });
  return {
    team,
    user,
    input: {
      teamId: team.id,
      userId: user.id,
      expectedVersion: 0,
      reason: 'Recover administration for this owned legacy team',
    },
  };
}

it('previews without writes, then atomically establishes one owner and its exact audit receipt', async () => {
  const { team, user, input } = await fixture();
  const preview = await previewOwnerBootstrap(input);
  expect(preview).toMatchObject({
    teamId: team.id,
    userId: user.id,
    expectedVersion: 0,
    ownerCount: 0,
    role: 'analyst',
    nextRole: 'owner',
  });
  expect((await User.findById(user.id).orFail()).role).toBe('analyst');
  expect(await PrivilegedAudit.countDocuments({ teamId: team.id })).toBe(0);
  const receipt = await applyOwnerBootstrap(input);
  expect(receipt).toMatchObject({
    teamId: team.id,
    userId: user.id,
    role: 'owner',
    version: 1,
  });
  expect((await User.findById(user.id).orFail()).roleVersion).toBe(1);
  expect((await User.findById(user.id).orFail()).lifecycleOperator).toBe(false);
  expect((await Team.findById(team.id).orFail()).governanceRoleVersion).toBe(1);
  expect(
    await PrivilegedAudit.findOne({
      teamId: team.id,
      correlationId: receipt.correlationId,
    }).lean(),
  ).toMatchObject({
    actorId: 'system:owner-bootstrap',
    operation: 'team.owner.bootstrap',
    outcome: 'allowed',
    resourceType: 'team_owner',
    resourceId: user.id,
    fromVersion: 0,
    toVersion: 1,
    reason: input.reason,
  });
});

it('serializes competing bootstrap operators through the same team version', async () => {
  const { team, input } = await fixture();
  const second = await User.create({
    team: team.id,
    role: 'operator',
    email: `${new mongoose.Types.ObjectId()}@example.test`,
  });
  const results = await Promise.allSettled([
    applyOwnerBootstrap(input),
    applyOwnerBootstrap({ ...input, userId: second.id }),
  ]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(
    1,
  );
  expect(await User.countDocuments({ team: team.id, role: 'owner' })).toBe(1);
  expect(
    await PrivilegedAudit.countDocuments({
      teamId: team.id,
      outcome: 'allowed',
    }),
  ).toBe(1);
  expect(
    await PrivilegedAudit.countDocuments({
      teamId: team.id,
      outcome: 'failed',
    }),
  ).toBe(1);
  expect((await Team.findById(team.id).orFail()).governanceRoleVersion).toBe(1);
});

it('refuses an existing owner or a stale reviewed team version without changes', async () => {
  const { team, user, input } = await fixture();
  await Team.updateOne(
    { _id: team.id },
    { $set: { governanceRoleVersion: 2 } },
  );
  await expect(applyOwnerBootstrap(input)).rejects.toThrow(/version/);
  await User.updateOne({ _id: user.id }, { $set: { role: 'owner' } });
  await expect(
    applyOwnerBootstrap({ ...input, expectedVersion: 2 }),
  ).rejects.toThrow(/owner/);
  expect((await Team.findById(team.id).orFail()).governanceRoleVersion).toBe(2);
  expect(
    await PrivilegedAudit.countDocuments({
      teamId: team.id,
      outcome: 'allowed',
    }),
  ).toBe(0);
});

it('never changes a foreign member or grants ownership to the wrong team', async () => {
  const owned = await fixture();
  const foreign = await fixture();
  await expect(
    applyOwnerBootstrap({ ...owned.input, userId: foreign.user.id }),
  ).rejects.toThrow(/member/);
  expect((await User.findById(foreign.user.id).orFail()).role).toBe('analyst');
  expect(
    await User.countDocuments({ team: owned.team.id, role: 'owner' }),
  ).toBe(0);
  expect(
    (await Team.findById(owned.team.id).orFail()).governanceRoleVersion,
  ).toBe(0);
});

it('rolls back the owner and team version when the in-transaction audit completion fails', async () => {
  const { team, user, input } = await fixture();
  const failure = jest
    .spyOn(audit, 'completeAudit')
    .mockRejectedValueOnce(new Error('Audit outcome write unavailable'));
  try {
    await expect(applyOwnerBootstrap(input)).rejects.toThrow(
      'Audit outcome write unavailable',
    );
    expect((await User.findById(user.id).orFail()).role).toBe('analyst');
    expect((await Team.findById(team.id).orFail()).governanceRoleVersion).toBe(
      0,
    );
    expect(
      await PrivilegedAudit.countDocuments({
        teamId: team.id,
        outcome: 'pending',
      }),
    ).toBe(1);
    expect(
      await PrivilegedAudit.countDocuments({
        teamId: team.id,
        outcome: 'allowed',
      }),
    ).toBe(0);
  } finally {
    failure.mockRestore();
  }
});
