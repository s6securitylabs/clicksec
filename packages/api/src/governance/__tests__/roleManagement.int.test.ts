import mongoose from 'mongoose';

import { deleteTeamMember } from '@/controllers/user';
import { changeTeamRole } from '@/governance/roleManagement';
import Team, { type ITeam } from '@/models/team';
import User, { type IUser } from '@/models/user';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

let team: mongoose.HydratedDocument<ITeam>;
let owner: mongoose.HydratedDocument<IUser>;
let admin: mongoose.HydratedDocument<IUser>;

const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
});
beforeEach(async () => {
  await Promise.all([Team.deleteMany({}), User.deleteMany({})]);
  team = await Team.create({ name: 'Team' });
  owner = await User.create({
    team: team._id,
    email: 'owner@example.test',
    role: 'owner',
  });
  admin = await User.create({
    team: team._id,
    email: 'admin@example.test',
    role: 'admin',
  });
});
afterAll(async () => {
  await Promise.all([Team.deleteMany({}), User.deleteMany({})]);
  await mongoose.disconnect();
});

it('prevents the last owner from being demoted and denies administrative escalation', async () => {
  await expect(
    changeTeamRole({
      teamId: team._id.toString(),
      actorId: owner._id.toString(),
      userId: owner._id.toString(),
      role: 'analyst',
    }),
  ).rejects.toThrow('last owner');
  await expect(
    changeTeamRole({
      teamId: team._id.toString(),
      actorId: admin._id.toString(),
      userId: admin._id.toString(),
      role: 'owner',
    }),
  ).rejects.toThrow('owner');
  expect((await User.findById(owner._id))?.role).toBe('owner');
});

it('serializes simultaneous owner demotions across server instances', async () => {
  await User.updateOne({ _id: admin._id }, { $set: { role: 'owner' } });
  const results = await Promise.allSettled([
    changeTeamRole({
      teamId: team._id.toString(),
      actorId: owner._id.toString(),
      userId: owner._id.toString(),
      role: 'analyst',
    }),
    changeTeamRole({
      teamId: team._id.toString(),
      actorId: admin._id.toString(),
      userId: admin._id.toString(),
      role: 'analyst',
    }),
  ]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(
    1,
  );
  expect(await User.countDocuments({ team: team._id, role: 'owner' })).toBe(1);
});

it('refuses foreign users even when their exact id is known', async () => {
  const foreign = await User.create({
    team: new mongoose.Types.ObjectId(),
    email: 'foreign@example.test',
    role: 'viewer',
  });
  await expect(
    changeTeamRole({
      teamId: team._id.toString(),
      actorId: owner._id.toString(),
      userId: foreign._id.toString(),
      role: 'analyst',
    }),
  ).rejects.toThrow();
  expect((await User.findById(foreign._id))?.role).toBe('viewer');
});

it('protects the last owner through the existing member deletion endpoint', async () => {
  await expect(
    deleteTeamMember(team._id, owner._id.toString(), owner._id),
  ).rejects.toThrow('last owner');
  expect(await User.findById(owner._id)).not.toBeNull();
  await expect(
    deleteTeamMember(team._id, admin._id.toString(), owner._id),
  ).resolves.toBeDefined();
});
