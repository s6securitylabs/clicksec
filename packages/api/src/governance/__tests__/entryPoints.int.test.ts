import express from 'express';
import mongoose from 'mongoose';
import supertest from 'supertest';

import { validateUserAccessKey } from '@/middleware/auth';
import PrivilegedAudit from '@/models/privilegedAudit';
import Team, { type ITeam } from '@/models/team';
import User, { type IUser } from '@/models/user';
import meRouter from '@/routers/api/me';
import teamRouter from '@/routers/api/team';
import externalTeam from '@/routers/external-api/v2/team';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

let team: mongoose.HydratedDocument<ITeam>;
let viewer: mongoose.HydratedDocument<IUser>;
let analyst: mongoose.HydratedDocument<IUser>;
let owner: mongoose.HydratedDocument<IUser>;
const instance = express();
instance.use(express.json());
instance.use('/me', validateUserAccessKey, meRouter);
instance.use('/team', validateUserAccessKey, teamRouter);
instance.use('/api/v2/team', validateUserAccessKey, externalTeam);
instance.post('/cases', validateUserAccessKey, (_req, res) =>
  res.json({ mutated: true }),
);

const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
});
beforeEach(async () => {
  await Promise.all([
    Team.deleteMany({}),
    User.deleteMany({}),
    PrivilegedAudit.deleteMany({}),
  ]);
  team = await Team.create({
    name: 'Governed team',
    apiKey: 'team-secret-current',
    previousApiKey: 'team-secret-previous',
    hookId: 'hook-secret',
  });
  viewer = await User.create({
    team: team._id,
    email: 'viewer@example.test',
    role: 'viewer',
  });
  analyst = await User.create({
    team: team._id,
    email: 'analyst@example.test',
    role: 'analyst',
  });
  owner = await User.create({
    team: team._id,
    email: 'owner@example.test',
    role: 'owner',
  });
});
afterAll(async () => {
  await Promise.all([
    Team.deleteMany({}),
    User.deleteMany({}),
    PrivilegedAudit.deleteMany({}),
  ]);
  await mongoose.disconnect();
});

const bearer = (user: typeof viewer) => `Bearer ${user.accessKey}`;

it('uses the same role controls through internal and external team routes', async () => {
  for (const prefix of ['/team', '/api/v2/team']) {
    await supertest(instance)
      .patch(`${prefix}/member/${viewer._id}/role`)
      .set('Authorization', bearer(owner))
      .send({ role: 'analyst' })
      .expect(200);
    expect((await User.findById(viewer._id))?.role).toBe('analyst');
    await supertest(instance)
      .patch(`${prefix}/member/${owner._id}/role`)
      .set('Authorization', bearer(viewer))
      .send({ role: 'viewer' })
      .expect(403);
  }
});

it('returns effective role without exposing team credentials to ordinary readers', async () => {
  for (const path of ['/me', '/team', '/api/v2/team']) {
    const response = await supertest(instance)
      .get(path)
      .set('Authorization', bearer(viewer))
      .expect(200);
    expect(JSON.stringify(response.body)).not.toMatch(
      /team-secret|hook-secret/,
    );
  }
  const me = await supertest(instance)
    .get('/me')
    .set('Authorization', bearer(owner))
    .expect(200);
  expect(me.body.role).toBe('owner');
  expect(me.body.team.apiKey).toBe('team-secret-current');
  expect(JSON.stringify(me.body)).not.toMatch(
    /team-secret-previous|hook-secret/,
  );
});

it('honors persisted role changes on the next API key request', async () => {
  await supertest(instance)
    .post('/cases')
    .set('Authorization', bearer(analyst))
    .expect(200);
  await User.updateOne({ _id: analyst._id }, { $set: { role: 'viewer' } });
  await supertest(instance)
    .post('/cases')
    .set('Authorization', bearer(analyst))
    .expect(403);
  const denial = await PrivilegedAudit.findOne({
    teamId: team._id.toString(),
    actorId: analyst._id.toString(),
    outcome: 'denied',
  });
  expect(denial?.permission).toBe('investigation:write');
});

it('never selects another team when the requested team is not the first record', async () => {
  const otherTeam = await Team.create({
    name: 'Other team',
    apiKey: 'foreign-team-secret',
  });
  const other = await User.create({
    team: otherTeam._id,
    email: 'other@example.test',
    role: 'viewer',
  });
  const response = await supertest(instance)
    .get('/me')
    .set('Authorization', bearer(other))
    .expect(200);
  expect(response.body.team.id).toBe(otherTeam._id.toString());
  expect(response.body.team.name).toBe('Other team');
  expect(JSON.stringify(response.body)).not.toMatch(
    /team-secret|foreign-team-secret/,
  );
});
