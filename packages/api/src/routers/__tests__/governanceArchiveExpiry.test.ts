import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

import { beginAudit, completeAudit } from '@/governance/audit';
import { authorizeRequest } from '@/middleware/permissions';
import User from '@/models/user';
import governanceRouter from '@/routers/api/governance';

jest.retryTimes(0);
jest.mock('@/governance/audit', () => ({
  ...jest.requireActual('@/governance/audit'),
  beginAudit: jest.fn(),
  completeAudit: jest.fn(),
}));
jest.mock('@/governance/archiveExpiryJobs', () => ({
  ...jest.requireActual('@/governance/archiveExpiryJobs'),
  listTeamArchiveExpiryJobs: (...args: unknown[]) => mockList(...args),
  startTeamArchiveExpiry: (...args: unknown[]) => mockStart(...args),
  readTeamArchiveExpiryJob: (...args: unknown[]) => mockRead(...args),
  reconcileTeamArchiveExpiryJob: (...args: unknown[]) => mockReconcile(...args),
}));
jest.mock('@/governance/archiveExpiryCandidates', () => ({
  listTeamArchiveExpiryCandidates: (...args: unknown[]) =>
    mockCandidates(...args),
}));
const mockCandidates = jest.fn();
const mockList = jest.fn();
const mockStart = jest.fn();
const mockRead = jest.fn();
const mockReconcile = jest.fn();
const auditId = '60000000-0000-4000-8000-000000000009';
const jobId = '60000000-0000-4000-8000-000000000001';
const team = new mongoose.Types.ObjectId();
const user = new User({
  email: 'expiry@example.test',
  team,
  role: 'owner',
  roleVersion: 1,
});
const intent = {
  pipelineId: new mongoose.Types.ObjectId().toString(),
  manifestId: jobId,
  expectedVersion: 1,
  reason: 'Expire the reviewed archive originals',
};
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
  jest.mocked(beginAudit).mockResolvedValue(auditId);
  jest.mocked(completeAudit).mockResolvedValue(undefined);
  mockList.mockResolvedValue({ jobs: [] });
  mockCandidates.mockResolvedValue({ archives: [] });
  mockStart.mockResolvedValue({ jobId, status: 'queued' });
  mockRead.mockResolvedValue({ jobId, status: 'running' });
  mockReconcile.mockResolvedValue({ jobId, status: 'queued', version: 5 });
});
it('uses the authenticated team and request audit for normal listing and reasoned admission', async () => {
  await request(app())
    .get('/governance/archive-expiry-jobs')
    .expect(200, { jobs: [] });
  await request(app())
    .get('/governance/archive-expiry-candidates')
    .expect(200, { archives: [] });
  await request(app())
    .post('/governance/archive-expiry-jobs')
    .send(intent)
    .expect(201, { jobId, status: 'queued' });
  expect(mockList).toHaveBeenCalledWith(
    expect.objectContaining({
      teamId: team.toString(),
      actorId: user._id.toString(),
    }),
  );
  expect(mockCandidates).toHaveBeenCalledWith(
    expect.objectContaining({
      teamId: team.toString(),
      actorId: user._id.toString(),
    }),
  );
  expect(mockStart).toHaveBeenCalledWith(
    expect.objectContaining({
      teamId: team.toString(),
      actorId: user._id.toString(),
      role: 'owner',
      parentCorrelationId: auditId,
    }),
    intent,
  );
});
it('refuses caller clocks and physical authority and enforces current access before controllers', async () => {
  for (const extra of [
    { cutoff: '2026-10-06' },
    { objects: [] },
    { endpoint: 'https://caller.invalid' },
    { teamId: team.toString() },
  ])
    await request(app())
      .post('/governance/archive-expiry-jobs')
      .send({ ...intent, ...extra })
      .expect(400);
  await request(app('viewer'))
    .get('/governance/archive-expiry-jobs')
    .expect(403);
  await request(app('viewer'))
    .get('/governance/archive-expiry-candidates')
    .expect(403);
  await request(app('viewer'))
    .post('/governance/archive-expiry-jobs')
    .send(intent)
    .expect(403);
  expect(mockList).not.toHaveBeenCalled();
  expect(mockStart).not.toHaveBeenCalled();
  expect(mockCandidates).not.toHaveBeenCalled();
});
it('validates job IDs and preserves reviewed recovery versions without accepting receipts', async () => {
  await request(app())
    .get(`/governance/archive-expiry-jobs/${jobId}`)
    .expect(200, { jobId, status: 'running' });
  await request(app())
    .get('/governance/archive-expiry-jobs/not-a-job')
    .expect(400);
  const body = {
    expectedVersion: 4,
    reason: 'Reconcile the same archive originals',
  };
  await request(app())
    .post(`/governance/archive-expiry-jobs/${jobId}/reconcile`)
    .send(body)
    .expect(200, { jobId, status: 'queued', version: 5 });
  expect(mockReconcile).toHaveBeenCalledWith(
    expect.objectContaining({
      teamId: team.toString(),
      actorId: user._id.toString(),
    }),
    jobId,
    body,
  );
  mockReconcile.mockClear();
  await request(app())
    .post(`/governance/archive-expiry-jobs/${jobId}/reconcile`)
    .send({ ...body, completed: true })
    .expect(400);
  await request(app('viewer'))
    .post(`/governance/archive-expiry-jobs/${jobId}/reconcile`)
    .send(body)
    .expect(403);
  expect(mockReconcile).not.toHaveBeenCalled();
});
