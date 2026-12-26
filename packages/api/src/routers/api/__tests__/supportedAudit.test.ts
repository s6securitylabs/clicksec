import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

import { authorizeRequest } from '@/middleware/permissions';
import { supportedProfile } from '@/middleware/supportedProfile';
import PrivilegedAudit from '@/models/privilegedAudit';
import User from '@/models/user';
import governance from '@/routers/api/governance';

jest.mock('@/models/privilegedAudit', () => ({
  __esModule: true,
  default: {
    find: jest.fn(),
    create: jest.fn(),
    updateOne: jest.fn(),
  },
}));

const teamId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const actorId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const auditId = 'cccccccccccccccccccccccc';
const createdAt = new Date('2026-10-17T19:00:00.000Z');
const lean = jest.fn();
const limit = jest.fn(() => ({ lean }));
const sort = jest.fn(() => ({ limit }));
const find = jest.mocked(PrivilegedAudit.find);

beforeEach(() => {
  jest.clearAllMocks();
  find.mockReturnValue({ sort } as unknown as ReturnType<
    typeof PrivilegedAudit.find
  >);
  jest.mocked(PrivilegedAudit.create).mockResolvedValue([] as never);
  jest
    .mocked(PrivilegedAudit.updateOne)
    .mockResolvedValue({ modifiedCount: 1 } as never);
  lean.mockResolvedValue([
    {
      _id: new mongoose.Types.ObjectId(auditId),
      teamId,
      actorId,
      correlationId: '11111111-1111-4111-8111-111111111111',
      permission: 'investigation:write',
      operation: 'http.patch',
      reason: 'Reviewed investigation summary',
      role: 'owner',
      version: 'role:0',
      outcome: 'allowed',
      statusCode: 200,
      createdAt,
      completedAt: createdAt,
      rawBody: 'Must never become an audit browser field',
    },
  ]);
});

function app(role?: string) {
  const service = express();
  service.use(express.json(), supportedProfile('single-node'));
  // Session identity is the only mocked HTTP boundary. Authorization, routing,
  // query validation, retrieval and response projection are the real consumers.
  service.use((req, res, next) => {
    if (!role) return res.sendStatus(401);
    req.user = new User({ _id: actorId, team: teamId, role, roleVersion: 0 });
    next();
  });
  service.use(authorizeRequest);
  service.use('/governance', governance);
  return service;
}

it.each(['owner', 'admin'])(
  'lets %s retrieve the existing bounded audit through the supported session route',
  async role => {
    const response = await request(app(role))
      .get('/governance/audit')
      .expect(200);
    expect(response.body).toEqual({
      data: [
        {
          id: auditId,
          createdAt: createdAt.toISOString(),
          actorId,
          correlationId: '11111111-1111-4111-8111-111111111111',
          permission: 'investigation:write',
          operation: 'http.patch',
          reason: 'Reviewed investigation summary',
          role: 'owner',
          version: 'role:0',
          outcome: 'allowed',
          statusCode: 200,
          completedAt: createdAt.toISOString(),
        },
      ],
    });
    expect(find).toHaveBeenCalledWith({ teamId });
    expect(limit).toHaveBeenCalledWith(26);
  },
);

it.each(['viewer', 'analyst', 'operator'])(
  'refuses %s before reading any audit records',
  async role => {
    await request(app(role)).get('/governance/audit').expect(403);
    expect(find).not.toHaveBeenCalled();
    expect(PrivilegedAudit.create).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId,
        teamId,
        role,
        permission: 'audit:read',
      }),
    );
  },
);

it('keeps signed-out access refused before querying records', async () => {
  await request(app()).get('/governance/audit').expect(401);
  expect(find).not.toHaveBeenCalled();
});

it.each([
  { limit: 0 },
  { limit: 51 },
  { limit: 1.5 },
  { outcome: 'invented' },
  { teamId },
  { actorId },
  { cursor: 'not-a-cursor' },
])('rejects invalid or caller-scoped retrieval input %j', async query => {
  await request(app('owner')).get('/governance/audit').query(query).expect(400);
  expect(find).not.toHaveBeenCalled();
});

it('retains the outcome filter and maximum page bound', async () => {
  await request(app('owner'))
    .get('/governance/audit')
    .query({ limit: 50, outcome: 'allowed' })
    .expect(200);
  expect(find).toHaveBeenCalledWith({ teamId, outcome: 'allowed' });
  expect(limit).toHaveBeenCalledWith(51);
});

it.each([
  ['get', '/api/v2/governance/audit'],
  ['get', '/governance/audit/extra'],
  ['get', '/governance/usage'],
  ['get', '/governance/storage-policy'],
  ['post', '/governance/audit'],
  ['patch', '/governance/audit'],
  ['delete', '/governance/audit'],
  ['head', '/governance/audit'],
  ['post', '/governance/retention-jobs'],
  ['post', '/governance/archive-expiry-jobs'],
] as const)(
  'keeps the held %s %s path outside dispatch',
  async (method, path) => {
    await request(app('owner'))[method](path).expect(404);
    expect(find).not.toHaveBeenCalled();
    expect(PrivilegedAudit.create).not.toHaveBeenCalled();
  },
);
