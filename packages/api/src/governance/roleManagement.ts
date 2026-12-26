import {
  can,
  effectiveRole,
  RoleSchema,
} from '@hyperdx/common-utils/dist/governancePermissions';
import { z } from 'zod';

import { type Db, type TeamId, toTeamId, transaction } from '@/storage/core';
import * as teams from '@/storage/teams';
import { BaseError, StatusCode } from '@/utils/errors';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';
import { objectIdSchema } from '@/utils/zod';

const changes = getCounter('hyperdx.governance.role_changes', {
  description: 'Role changes by bounded operation and outcome.',
});

function refusal(message: string, code = StatusCode.FORBIDDEN) {
  return new BaseError(message, code, true, message);
}

export async function withTeamRoleTransaction<T>(
  input: { teamId: string; actorId: string; userId: string },
  work: (context: {
    db: Db;
    team: TeamId;
    target: teams.UserRecord;
    actorRole: ReturnType<typeof effectiveRole>;
  }) => Promise<T>,
): Promise<T> {
  const args = z
    .object({
      teamId: objectIdSchema,
      actorId: objectIdSchema,
      userId: objectIdSchema,
    })
    .strict()
    .parse(input);
  setBusinessContext({ teamId: args.teamId, userId: args.actorId });
  const team = toTeamId(args.teamId);
  const result = await transaction(async db => {
    // Every ownership/role removal touches this same team record. Mongo
    // retries competing transactions against a fresh ownership snapshot.
    if (!(await teams.advanceRoleVersion(team, db)))
      throw refusal('Team not found', StatusCode.NOT_FOUND);
    const actor = await teams.getUser(team, args.actorId, db);
    const target = await teams.getUser(team, args.userId, db);
    if (!actor || !target)
      throw refusal('Team member not found', StatusCode.NOT_FOUND);
    const actorRole = effectiveRole(actor);
    if (!can(actorRole, 'team:manage'))
      throw refusal('Team administration permission required');
    if (
      (target.role === 'owner' || target.role === 'admin') &&
      actorRole !== 'owner'
    )
      throw refusal('An owner must manage privileged members');
    return work({ db, team, target, actorRole });
  });
  if (result === undefined)
    throw new Error('Role transaction returned no receipt');
  return result;
}

export async function assertOwnerSurvives(
  team: TeamId,
  userId: string,
  db: Db,
) {
  const otherOwners = await teams.countOwners(team, { except: userId }, db);
  if (otherOwners === 0)
    throw refusal(
      'The last owner cannot be removed or demoted',
      StatusCode.CONFLICT,
    );
}

export async function changeTeamRole(input: {
  teamId: string;
  actorId: string;
  userId: string;
  role: z.infer<typeof RoleSchema>;
}) {
  const { role, ...identity } = z
    .object({
      teamId: objectIdSchema,
      actorId: objectIdSchema,
      userId: objectIdSchema,
      role: RoleSchema,
    })
    .strict()
    .parse(input);
  try {
    const result = await withTeamRoleTransaction(
      identity,
      async ({ db, team, target, actorRole }) => {
        if ((role === 'owner' || role === 'admin') && actorRole !== 'owner')
          throw refusal('An owner must grant privileged roles');
        if (target.role === 'owner' && role !== 'owner')
          await assertOwnerSurvives(team, identity.userId, db);
        const changed = await teams.setUserRole(team, target.id, role, db);
        if (!changed)
          throw refusal('Team member not found', StatusCode.NOT_FOUND);
        return { userId: changed.id, role, roleVersion: changed.roleVersion };
      },
    );
    changes.add(1, { operation: 'change', outcome: 'stored' });
    return result;
  } catch (error) {
    changes.add(1, { operation: 'change', outcome: 'refused' });
    throw error;
  }
}
