import type { UserRole } from '@hyperdx/common-utils/dist/governancePermissions';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

import { deleteTeamMember } from '@/controllers/user';
import {
  changeTeamRole,
  withTeamRoleTransaction,
} from '@/governance/roleManagement';
import { authorizeRequest } from '@/middleware/permissions';
import { supportedProfile } from '@/middleware/supportedProfile';
import Alert from '@/models/alert';
import router from '@/routers/teamRoles';
import type { TeamRecord, UserRecord } from '@/storage/teams';
import * as teams from '@/storage/teams';
import { BaseError } from '@/utils/errors';

jest.mock('@/governance/audit', () => ({
  beginAudit: jest.fn(async () => 'audit'),
  completeAudit: jest.fn(async () => undefined),
}));

jest.mock('@/storage/teams', () => ({
  advanceRoleVersion: jest.fn(),
  countOwners: jest.fn(),
  deleteUser: jest.fn(),
  getUser: jest.fn(),
  setUserRole: jest.fn(),
}));

const teamId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const actorId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const userId = 'cccccccccccccccccccccccc';
const identity = { teamId, actorId, userId };
const commitMetadata = { ok: 1, operationTime: 'database commit metadata' };
const transact = jest.fn();
const endSession = jest.fn();
const session = {
  withTransaction: transact,
  endSession,
} as unknown as mongoose.ClientSession;
const save = jest.mocked(teams.setUserRole);
let actor: UserRecord;
let target: UserRecord;

const member = (id: string, role: UserRole, roleVersion = 0): UserRecord => ({
  _id: new mongoose.Types.ObjectId(id),
  id,
  accessKey: 'key',
  createdAt: new Date(0),
  email: `${role}@example.test`,
  name: role,
  team: new mongoose.Types.ObjectId(teamId),
  lifecycleOperator: false,
  role,
  roleVersion,
});

function newTarget(role: UserRole = 'viewer', roleVersion = 0) {
  target = member(userId, role, roleVersion);
}

beforeEach(() => {
  jest.clearAllMocks();
  actor = member(actorId, 'owner');
  newTarget();
  // The installed Mongo driver resolves with commit metadata, not fn's value.
  transact.mockImplementation(async (fn: () => Promise<unknown>) => {
    await fn();
    return commitMetadata;
  });
  endSession.mockResolvedValue(undefined);
  jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
  jest.mocked(teams.advanceRoleVersion).mockResolvedValue({} as TeamRecord);
  jest
    .mocked(teams.getUser)
    .mockImplementation(async (team, id) =>
      team !== teamId
        ? null
        : id === actorId
          ? actor
          : id === userId
            ? target
            : null,
    );
  save.mockImplementation(async (_team, _id, role) => {
    target = { ...target, role, roleVersion: (target.roleVersion ?? 0) + 1 };
    return target;
  });
});
afterEach(() => jest.restoreAllMocks());

function app() {
  const service = express();
  service.use(express.json(), supportedProfile('single-node'));
  service.use((req, _res, next) => {
    req.user = actor;
    next();
  });
  service.use(authorizeRequest);
  service.use('/team', router);
  service.use(
    (
      error: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) =>
      res.status(error instanceof BaseError ? error.statusCode : 500).json({
        message: error.message,
      }),
  );
  return service;
}

it('returns the exact saved role receipt through the supported route', async () => {
  const response = await request(app())
    .patch(`/team/member/${userId}/role`)
    .send({ role: 'analyst' })
    .expect(200);
  expect(response.body).toEqual({ userId, role: 'analyst', roleVersion: 1 });
  expect(target.role).toBe('analyst');
  expect(target.roleVersion).toBe(1);
  expect(save).toHaveBeenCalledWith(teamId, userId, 'analyst', session);
  expect(transact).toHaveBeenCalledWith(expect.any(Function), {
    readConcern: { level: 'snapshot' },
    writeConcern: { w: 'majority' },
  });
  expect(endSession).toHaveBeenCalledTimes(1);
});

it('returns the last callback receipt when the driver retries the transaction', async () => {
  transact.mockImplementation(async (fn: () => Promise<unknown>) => {
    await fn();
    // Model the fresh target read on a retried transaction attempt.
    newTarget('operator', 8);
    await fn();
    return commitMetadata;
  });
  await expect(
    changeTeamRole({ ...identity, role: 'analyst' }),
  ).resolves.toEqual({
    userId,
    role: 'analyst',
    roleVersion: 9,
  });
  expect(endSession).toHaveBeenCalledTimes(1);
});

it('does not publish a callback receipt when the commit fails', async () => {
  transact.mockImplementation(async (fn: () => Promise<unknown>) => {
    await fn();
    throw new Error('commit failed');
  });
  const response = await request(app())
    .patch(`/team/member/${userId}/role`)
    .send({ role: 'analyst' })
    .expect(500);
  expect(response.body).toEqual({ message: 'commit failed' });
  expect(endSession).toHaveBeenCalledTimes(1);
});

it('rejects a missing callback receipt even when Mongo returns commit metadata', async () => {
  await expect(
    withTeamRoleTransaction(identity, async () => undefined),
  ).rejects.toThrow('Role transaction returned no receipt');
  expect(endSession).toHaveBeenCalledTimes(1);
});

it('keeps viewer refusal before the transaction', async () => {
  actor.role = 'viewer';
  await request(app())
    .patch(`/team/member/${userId}/role`)
    .send({ role: 'admin' })
    .expect(403);
  expect(mongoose.startSession).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it('keeps last-owner demotion refused without saving a role', async () => {
  newTarget('owner');
  jest.mocked(teams.countOwners).mockResolvedValue(0);
  await request(app())
    .patch(`/team/member/${userId}/role`)
    .send({ role: 'viewer' })
    .expect(409);
  expect(save).not.toHaveBeenCalled();
  expect(endSession).toHaveBeenCalledTimes(1);
});

it('keeps privileged role grants restricted to owners', async () => {
  actor.role = 'admin';
  await request(app())
    .patch(`/team/member/${userId}/role`)
    .send({ role: 'owner' })
    .expect(403);
  expect(save).not.toHaveBeenCalled();
  expect(endSession).toHaveBeenCalledTimes(1);
});

it('returns the removed member to the other transaction-helper caller', async () => {
  const transfer = jest.spyOn(Alert, 'updateMany').mockResolvedValue({} as any);
  const remove = jest.mocked(teams.deleteUser).mockResolvedValue(target);
  await expect(deleteTeamMember(teamId, userId, actorId)).resolves.toBe(target);
  expect(transfer).toHaveBeenCalledWith(
    { team: teamId, createdBy: new mongoose.Types.ObjectId(userId) },
    { $set: { createdBy: new mongoose.Types.ObjectId(actorId) } },
    { session },
  );
  expect(remove).toHaveBeenCalledWith(teamId, userId, session);
  expect(endSession).toHaveBeenCalledTimes(1);
});
