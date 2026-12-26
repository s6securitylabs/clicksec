import type mongoose from 'mongoose';

import type { ITeam } from '@/models/team';
import type { IUser } from '@/models/user';

import type { TeamRecord, UserRecord } from './types';

// Turn Mongoose documents into plain records. Reading a document first, and
// not using `lean`, fills in defaults that an older record does not hold.

export const toTeam = (
  document: mongoose.HydratedDocument<ITeam>,
): TeamRecord => ({
  ...document.toObject<ITeam>({ virtuals: false, versionKey: false }),
  id: document._id.toString(),
});

export const toUser = (
  document: mongoose.HydratedDocument<IUser>,
): UserRecord => {
  // Signing in and registering load these. They must not go any further.
  const {
    hash: _hash,
    salt: _salt,
    passwordMethod: _passwordMethod,
    ...user
  } = document.toObject<
    IUser & { hash?: string; salt?: string; passwordMethod?: string }
  >({
    virtuals: false,
    versionKey: false,
  });
  return { ...user, id: document._id.toString() };
};
