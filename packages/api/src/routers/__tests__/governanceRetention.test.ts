import { randomUUID } from 'node:crypto';

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

import { beginAudit, completeAudit } from '@/governance/audit';
import { cancelTeamHotRetentionJob } from '@/governance/hotRetentionCancellationApi';
import {
  listTeamHotRetentionJobs,
  startTeamHotRetention,
} from '@/governance/hotRetentionJobs';
import { authorizeRequest } from '@/middleware/permissions';
import User from '@/models/user';
import governanceRouter from '@/routers/api/governance';
import { managedHotTables } from '@/services/provisioning/managedSchema';

jest.mock('@/governance/hotRetentionCancellationApi');

jest.mock('@/governance/audit', () => ({
  ...jest.requireActual<typeof import('@/governance/audit')>(
    '@/governance/audit',
  ),
  beginAudit: jest.fn(),
  completeAudit: jest.fn(),
}));
jest.mock('@/governance/hotRetentionJobs', () => ({
  ...jest.requireActual<typeof import('@/governance/hotRetentionJobs')>(
    '@/governance/hotRetentionJobs',
  ),
  listTeamHotRetentionJobs: jest.fn(),
  startTeamHotRetention: jest.fn(),
}));
const team = new mongoose.Types.ObjectId();
const user = new User({
  email: 'retention-owned@example.test',
  team,
  role: 'owner',
  roleVersion: 1,
});
function app(role: 'owner' | 'viewer' = 'owner') {
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    user.role = role;
    req.user = user;
    next();
  });
  server.use(authorizeRequest);
  server.use('/governance', governanceRouter);
  return server;
}
beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(beginAudit)
    .mockResolvedValue('00000000-0000-4000-8000-000000000001');
  jest.mocked(completeAudit).mockResolvedValue(undefined);
  jest.mocked(listTeamHotRetentionJobs).mockResolvedValue({ jobs: [] });
});

it('scopes the normal owner listing to the authenticated team and actor', async () => {
  await request(app())
    .get('/governance/retention-jobs')
    .expect(200, { jobs: [] });
  expect(listTeamHotRetentionJobs).toHaveBeenCalledWith(
    expect.objectContaining({
      teamId: team.toString(),
      actorId: user._id.toString(),
      role: 'owner',
    }),
  );
});
it('rejects caller cutoff authority and denies the viewer before the storage controller', async () => {
  await request(app())
    .post('/governance/retention-jobs')
    .send({
      expectedVersion: 1,
      reason: 'Reviewed retention',
      cutoffNanos: '1',
    })
    .expect(400);
  expect(startTeamHotRetention).not.toHaveBeenCalled();
  await request(app('viewer')).get('/governance/retention-jobs').expect(403);
  await request(app('viewer'))
    .post('/governance/retention-jobs')
    .send({ expectedVersion: 1, reason: 'Reviewed retention' })
    .expect(403);
  expect(listTeamHotRetentionJobs).not.toHaveBeenCalled();
  expect(startTeamHotRetention).not.toHaveBeenCalled();
});

it('accepts only a reviewed cancellation reason/version and carries the authenticated owner', async () => {
  const jobId = randomUUID();
  const result: Awaited<ReturnType<typeof cancelTeamHotRetentionJob>> = {
    jobId,
    version: 5,
    status: 'cancelled',
    retentionDays: 30,
    cutoffNanos: '1750000000123456789',
    createdAt: new Date().toISOString(),
    steps: managedHotTables.map(table => ({ table, state: 'planned' })),
  };
  jest.mocked(cancelTeamHotRetentionJob).mockResolvedValue(result);
  await request(app())
    .post(`/governance/retention-jobs/${jobId}/cancel`)
    .send({ expectedVersion: 4, reason: 'Cancel the drained run' })
    .expect(200, result);
  expect(cancelTeamHotRetentionJob).toHaveBeenCalledWith(
    expect.objectContaining({
      teamId: team.toString(),
      actorId: user._id.toString(),
      role: 'owner',
    }),
    jobId,
    { expectedVersion: 4, reason: 'Cancel the drained run' },
  );
  jest.mocked(cancelTeamHotRetentionJob).mockClear();
  await request(app())
    .post(`/governance/retention-jobs/${jobId}/cancel`)
    .send({
      expectedVersion: 4,
      reason: 'Cancel the drained run',
      attempts: [],
    })
    .expect(400);
  await request(app('viewer'))
    .post(`/governance/retention-jobs/${jobId}/cancel`)
    .send({ expectedVersion: 4, reason: 'Cancel the drained run' })
    .expect(403);
  expect(cancelTeamHotRetentionJob).not.toHaveBeenCalled();
});
