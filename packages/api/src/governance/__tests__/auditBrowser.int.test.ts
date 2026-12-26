import express from 'express';
import mongoose from 'mongoose';
import supertest from 'supertest';

import { validateUserAccessKey } from '@/middleware/auth';
import PrivilegedAudit from '@/models/privilegedAudit';
import Team from '@/models/team';
import User from '@/models/user';
import governance from '@/routers/api/governance';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const app = express();
app.use(express.json());
app.use('/governance', validateUserAccessKey, governance);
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

it('paginates equal timestamps without losing rows or returning another team audit', async () => {
  const team = await Team.create({ name: 'Audit browser owner' });
  const foreign = await Team.create({ name: 'Foreign audit owner' });
  teams.push(team.id, foreign.id);
  const owner = await User.create({
    team: team.id,
    role: 'owner',
    email: 'audit-owner@example.test',
  });
  const createdAt = new Date('2026-10-01T12:00:00Z');
  const rows = await PrivilegedAudit.create(
    Array.from({ length: 6 }, (_, i) => ({
      teamId: i === 5 ? foreign.id : team.id,
      actorId: 'owned actor',
      correlationId: `browser-${new mongoose.Types.ObjectId()}`,
      permission: 'pipeline:write',
      operation: 'http.patch',
      reason: 'reviewed change',
      role: 'owner',
      version: 'role:1',
      outcome: i === 4 ? 'pending' : 'allowed',
      createdAt,
    })),
  );
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const response = await supertest(app)
      .get('/governance/audit')
      .query({ limit: 2, ...(cursor ? { cursor } : {}) })
      .set('Authorization', `Bearer ${owner.accessKey}`)
      .expect(200);
    seen.push(...response.body.data.map((row: { id: string }) => row.id));
    cursor = response.body.nextCursor;
  } while (cursor);
  expect(new Set(seen).size).toBe(5);
  expect(seen).toHaveLength(5);
  expect(seen).not.toContain(rows[5].id);
  const pending = await supertest(app)
    .get('/governance/audit')
    .query({ outcome: 'pending' })
    .set('Authorization', `Bearer ${owner.accessKey}`)
    .expect(200);
  expect(pending.body.data.map((row: { id: string }) => row.id)).toEqual([
    rows[4].id,
  ]);
});

it('refuses a viewer and invalid cursors without exposing or changing audit records', async () => {
  const team = await Team.create({ name: 'Audit permission fixture' });
  teams.push(team.id);
  const viewer = await User.create({
    team: team.id,
    role: 'viewer',
    email: 'audit-viewer@example.test',
  });
  const owner = await User.create({
    team: team.id,
    role: 'owner',
    email: 'audit-reader@example.test',
  });
  await supertest(app)
    .get('/governance/audit')
    .set('Authorization', `Bearer ${viewer.accessKey}`)
    .expect(403);
  await supertest(app)
    .get('/governance/audit')
    .query({ cursor: 'not-a-cursor' })
    .set('Authorization', `Bearer ${owner.accessKey}`)
    .expect(400);
  await supertest(app)
    .get('/governance/audit')
    .query({ limit: 10000 })
    .set('Authorization', `Bearer ${owner.accessKey}`)
    .expect(400);
  const denial = await PrivilegedAudit.findOne({
    teamId: team.id,
    actorId: viewer.id,
  }).orFail();
  expect(denial.outcome).toBe('denied');
});
