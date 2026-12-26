import mongoose from 'mongoose';

import {
  assertOwnerSurvives,
  withTeamRoleTransaction,
} from '@/governance/roleManagement';
import type { ObjectId } from '@/models';
import Alert from '@/models/alert';
import { teamIdOf } from '@/storage/core';
import * as teams from '@/storage/teams';

export {
  findUserByAccessKey,
  findUserByEmail,
  findUserById,
  findUserByOidcIdentity,
  linkUserOidcIdentityByEmail,
} from '@/storage/teams/allTeams';

export const findUsersByTeam = (team: string | ObjectId) =>
  teams.listUsers(teamIdOf(team));

export async function deleteTeamMember(
  teamId: string | ObjectId,
  userIdToDelete: string,
  userIdRequestingDelete: string | ObjectId,
) {
  return withTeamRoleTransaction(
    {
      teamId: teamId.toString(),
      actorId: userIdRequestingDelete.toString(),
      userId: userIdToDelete,
    },
    async ({ db, team, target }) => {
      if (target.role === 'owner')
        await assertOwnerSurvives(team, userIdToDelete, db);
      await Alert.updateMany(
        {
          createdBy: new mongoose.Types.ObjectId(userIdToDelete),
          team: teamId,
        },
        {
          $set: {
            createdBy: new mongoose.Types.ObjectId(userIdRequestingDelete),
          },
        },
        { session: db },
      );
      return teams.deleteUser(team, userIdToDelete, db);
    },
  );
}
