import type mongoose from 'mongoose';

import TeamInviteModel from '@/models/teamInvite';
import { type TeamId, toObjectId } from '@/storage/core';
import { isDuplicateKeyError } from '@/utils/errors';

import { DuplicateInviteError, type TeamInvite } from './types';

export const toInvite = (document: mongoose.Document): TeamInvite =>
  document.toObject<TeamInvite>({ versionKey: false });

export async function listInvites(team: TeamId): Promise<TeamInvite[]> {
  return (await TeamInviteModel.find({ teamId: team })).map(toInvite);
}

/** `email` must be in lower case, as it is stored. */
export async function findInviteByEmail(
  team: TeamId,
  email: string,
): Promise<TeamInvite | null> {
  const found = await TeamInviteModel.findOne({ teamId: team, email });
  return found && toInvite(found);
}

/** Throws DuplicateInviteError when the address already has one. */
export async function createInvite(
  team: TeamId,
  invite: Pick<TeamInvite, 'name' | 'email' | 'role' | 'token'>,
): Promise<TeamInvite> {
  try {
    return toInvite(await TeamInviteModel.create({ ...invite, teamId: team }));
  } catch (error) {
    if (isDuplicateKeyError(error)) throw new DuplicateInviteError();
    throw error;
  }
}

/** False when there was nothing to delete. */
export async function deleteInvite(team: TeamId, id: string): Promise<boolean> {
  const _id = toObjectId(id);
  if (_id == null) return false;
  const deleted = await TeamInviteModel.deleteOne({ _id, teamId: team });
  return deleted.deletedCount === 1;
}
