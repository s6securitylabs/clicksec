import { randomUUID } from 'node:crypto';

import type { UserRole } from '@hyperdx/common-utils/dist/governancePermissions';

import User from '@/models/user';
import { type Db, type TeamId, toObjectId } from '@/storage/core';

import { toUser } from './records';
import type { UserRecord } from './types';

/** The members of a team, oldest first. */
export async function listUsers(team: TeamId): Promise<UserRecord[]> {
  return (await User.find({ team }).sort({ createdAt: 1 })).map(toUser);
}

export async function getUser(
  team: TeamId,
  id: string,
  db?: Db,
): Promise<UserRecord | null> {
  const _id = toObjectId(id);
  if (_id == null) return null;
  const found = await User.findOne({ _id, team }, null, { session: db });
  return found && toUser(found);
}

/** False for somebody who can only use single sign-on. */
export async function hasPassword(team: TeamId, id: string): Promise<boolean> {
  const _id = toObjectId(id);
  if (_id == null) return false;
  return (
    (await User.exists({
      _id,
      team,
      hash: { $nin: [null, ''] },
      salt: { $nin: [null, ''] },
    })) != null
  );
}

/** The old key stops working at once. Null when the team has no such member. */
export async function replaceAccessKey(
  team: TeamId,
  id: string,
): Promise<string | null> {
  const _id = toObjectId(id);
  if (_id == null) return null;
  const updated = await User.findOneAndUpdate(
    { _id, team },
    { $set: { accessKey: randomUUID() } },
    { new: true },
  );
  return updated && updated.accessKey;
}

/** How many owners a team has, without counting the user `except`. */
export async function countOwners(
  team: TeamId,
  { except }: { except?: string } = {},
  db?: Db,
): Promise<number> {
  return User.countDocuments(
    {
      team,
      role: 'owner',
      ...(except != null && { _id: { $ne: except } }),
    },
    { session: db },
  );
}

/** Null when the team has no such member. */
export async function setUserRole(
  team: TeamId,
  id: string,
  role: UserRole,
  db: Db,
): Promise<UserRecord | null> {
  const _id = toObjectId(id);
  if (_id == null) return null;
  const updated = await User.findOneAndUpdate(
    { _id, team },
    { $set: { role }, $inc: { roleVersion: 1 } },
    { session: db, new: true, runValidators: true },
  );
  return updated && toUser(updated);
}

/** Null when the team has no such member. */
export async function deleteUser(
  team: TeamId,
  id: string,
  db: Db,
): Promise<UserRecord | null> {
  const _id = toObjectId(id);
  if (_id == null) return null;
  const deleted = await User.findOneAndDelete({ _id, team }, { session: db });
  return deleted && toUser(deleted);
}

/**
 * Put a user who has just registered into their new team. Null when there is
 * no such user, or they already belong to a team.
 */
export async function addUserToTeam(
  team: TeamId,
  id: string,
  { name }: { name: string },
): Promise<UserRecord | null> {
  const _id = toObjectId(id);
  if (_id == null) return null;
  const updated = await User.findOneAndUpdate(
    { _id, team: null },
    { $set: { team, name } },
    { new: true },
  );
  return updated && toUser(updated);
}
