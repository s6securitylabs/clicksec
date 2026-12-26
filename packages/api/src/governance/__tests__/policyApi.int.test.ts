import express from 'express';
import mongoose from 'mongoose';
import supertest from 'supertest';

import {
  createLegalHold,
  ensureStoragePolicy,
} from '@/governance/storagePolicy';
import { validateUserAccessKey } from '@/middleware/auth';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import Team from '@/models/team';
import User from '@/models/user';
import governance from '@/routers/api/governance';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';
import { BaseError } from '@/utils/errors';

const app = express();
app.use(express.json());
app.use('/governance', validateUserAccessKey, governance);
app.use(
  (
    error: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    res.status(error instanceof BaseError ? error.statusCode : 500).json({
      message: error instanceof Error ? error.message : 'Operation failed',
    });
  },
);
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
    StoragePolicy.deleteMany({ teamId: { $in: teams } }),
    PrivilegedAudit.deleteMany({ teamId: { $in: teams } }),
    User.deleteMany({ team: { $in: teams } }),
    Team.deleteMany({ _id: { $in: teams } }),
  ]);
  await mongoose.disconnect();
});
async function fixture(role: 'owner' | 'viewer' | 'analyst' = 'owner') {
  const team = await Team.create({ name: 'Owned policy API' });
  teams.push(team.id);
  const user = await User.create({
    team: team.id,
    role,
    email: `${new mongoose.Types.ObjectId()}@example.test`,
  });
  await ensureStoragePolicy(team.id);
  return { teamId: team.id, authorization: `Bearer ${user.accessKey}` };
}
it('keeps usage team-scoped, refuses readers and reports unavailable observations explicitly', async () => {
  const owner = await fixture();
  const other = await fixture();
  for (const role of ['viewer', 'analyst'] as const) {
    const reader = await fixture(role);
    await supertest(app)
      .get('/governance/usage')
      .set('Authorization', reader.authorization)
      .expect(403);
  }
  await supertest(app)
    .post('/governance/usage')
    .set('Authorization', owner.authorization)
    .send({ teamId: other.teamId })
    .expect(400);
  const observed = await supertest(app)
    .get('/governance/usage')
    .set('Authorization', owner.authorization)
    .expect(200);
  expect(observed.body.hot).toEqual({
    status: 'unavailable',
    reason: 'unavailable',
  });
  expect(observed.body.archive).toEqual({
    status: 'unavailable',
    reason: 'unavailable',
  });
  expect(observed.body.estimates).toMatchObject({
    hot: null,
    archive: null,
    complete: false,
  });
  expect(JSON.stringify(observed.body)).not.toContain(other.teamId);
});
it('reads and updates only the authenticated team, with exact CAS and a durable domain receipt', async () => {
  const owner = await fixture();
  const foreign = await fixture();
  const read = await supertest(app)
    .get('/governance/storage-policy')
    .set('Authorization', owner.authorization)
    .expect(200);
  expect(read.body).toMatchObject({
    version: 1,
    hotRetentionDays: 30,
    archiveRetentionDays: 365,
    holds: [],
  });
  const body = {
    expectedVersion: 1,
    hotRetentionDays: 7,
    archiveRetentionDays: 730,
    reason: 'Set reviewed retention bounds',
  };
  await supertest(app)
    .patch('/governance/storage-policy')
    .set('Authorization', owner.authorization)
    .send(body)
    .expect(200);
  await supertest(app)
    .patch('/governance/storage-policy')
    .set('Authorization', owner.authorization)
    .send(body)
    .expect(409);
  await supertest(app)
    .patch('/governance/storage-policy')
    .set('Authorization', owner.authorization)
    .send({ ...body, teamId: foreign.teamId })
    .expect(400);
  expect(
    (await StoragePolicy.findOne({ teamId: foreign.teamId }).orFail()).version,
  ).toBe(1);
  expect(
    await PrivilegedAudit.findOne({
      teamId: owner.teamId,
      operation: 'storage.retention.update',
      outcome: 'allowed',
    }).lean(),
  ).toMatchObject({
    resourceType: 'storage_policy',
    resourceId: owner.teamId,
    fromVersion: 1,
    toVersion: 2,
    reason: body.reason,
  });
});
it('refuses ordinary readers before changing retention', async () => {
  for (const role of ['viewer', 'analyst'] as const) {
    const user = await fixture(role);
    await supertest(app)
      .get('/governance/storage-policy')
      .set('Authorization', user.authorization)
      .expect(403);
    await supertest(app)
      .patch('/governance/storage-policy')
      .set('Authorization', user.authorization)
      .send({
        expectedVersion: 1,
        hotRetentionDays: 1,
        archiveRetentionDays: 1,
        reason: 'Change',
      })
      .expect(403);
    expect(
      (await StoragePolicy.findOne({ teamId: user.teamId }).orFail()).version,
    ).toBe(1);
  }
});
it('releases exactly an owned hold and reviewed version while preserving foreign holds', async () => {
  const owner = await fixture();
  const foreign = await fixture();
  const held = await createLegalHold({
    teamId: owner.teamId,
    actorId: 'internal-fixture',
    reason: 'Existing held evidence',
    expectedVersion: 1,
  });
  const path = `/governance/storage-policy/holds/${held.hold.id}/release`;
  await supertest(app)
    .post(path)
    .set('Authorization', foreign.authorization)
    .send({ expectedVersion: 1, reason: 'Release' })
    .expect(409);
  await supertest(app)
    .post(path)
    .set('Authorization', owner.authorization)
    .send({ expectedVersion: 1, reason: 'Release' })
    .expect(409);
  const response = await supertest(app)
    .post(path)
    .set('Authorization', owner.authorization)
    .send({ expectedVersion: 2, reason: 'Investigation concluded' })
    .expect(200);
  expect(response.body).toMatchObject({ version: 3, holds: [] });
  expect(
    await PrivilegedAudit.findOne({
      teamId: owner.teamId,
      operation: 'storage.hold.release',
      outcome: 'allowed',
    }).lean(),
  ).toMatchObject({ fromVersion: 2, toVersion: 3 });
});
it('refuses a public hold when physical protection cannot be observed, retaining all policy state', async () => {
  const owner = await fixture();
  const response = await supertest(app)
    .post('/governance/storage-policy/holds')
    .set('Authorization', owner.authorization)
    .send({ expectedVersion: 1, reason: 'Preserve original evidence' })
    .expect(503);
  expect(response.body.message).toMatch(/protection/i);
  expect(
    (await StoragePolicy.findOne({ teamId: owner.teamId }).orFail()).holds,
  ).toHaveLength(0);
  expect(
    (await StoragePolicy.findOne({ teamId: owner.teamId }).orFail()).version,
  ).toBe(1);
  expect(
    await PrivilegedAudit.findOne({
      teamId: owner.teamId,
      operation: 'storage.hold.create',
    }).lean(),
  ).toMatchObject({ outcome: 'failed', statusCode: 503 });
});
