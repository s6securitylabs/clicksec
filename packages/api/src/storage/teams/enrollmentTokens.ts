import type mongoose from 'mongoose';

import EnrollmentTokenModel from '@/models/enrollmentToken';
import { type TeamId, toObjectId } from '@/storage/core';

import type { EnrollmentToken, EnrollmentTokenWithDigest } from './types';

const toPlain = (document: mongoose.Document): EnrollmentToken => {
  const { digest: _digest, ...token } =
    document.toObject<EnrollmentTokenWithDigest>({ versionKey: false });
  return token;
};

export async function createEnrollmentToken(
  team: TeamId,
  token: Pick<
    EnrollmentTokenWithDigest,
    'instanceUid' | 'role' | 'digest' | 'prefix' | 'expiresAt' | 'createdBy'
  >,
): Promise<EnrollmentToken> {
  const { role, ...fields } = token;
  return toPlain(
    await EnrollmentTokenModel.create({
      ...fields,
      ...(role && { role }),
      team,
    }),
  );
}

/** Newest first. */
export async function listEnrollmentTokens(
  team: TeamId,
): Promise<EnrollmentToken[]> {
  return (
    await EnrollmentTokenModel.find({ team }).sort({ createdAt: -1 })
  ).map(toPlain);
}

/** Null when there is no such token, or it was revoked before. */
export async function revokeEnrollmentToken(
  team: TeamId,
  id: string,
  now: Date,
): Promise<EnrollmentToken | null> {
  const _id = toObjectId(id);
  if (_id == null) return null;
  const revoked = await EnrollmentTokenModel.findOneAndUpdate(
    { _id, team, revokedAt: { $exists: false } },
    { $set: { revokedAt: now } },
    { new: true, runValidators: true },
  );
  return revoked && toPlain(revoked);
}

/** Does nothing to a token that has been revoked. */
export async function markEnrollmentTokenUsed(
  team: TeamId,
  id: string,
  now: Date,
): Promise<void> {
  const _id = toObjectId(id);
  if (_id == null) return;
  await EnrollmentTokenModel.updateOne(
    { _id, team, revokedAt: { $exists: false } },
    { $set: { lastUsedAt: now } },
  );
}
