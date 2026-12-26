import type mongoose from 'mongoose';

import EnrollmentTokenModel from '@/models/enrollmentToken';
import PrivilegedAudit from '@/models/privilegedAudit';
import Team from '@/models/team';
import TeamInviteModel from '@/models/teamInvite';
import User, { type IUser, type UserDocument } from '@/models/user';
import { type TeamId, toObjectId, toTeamId } from '@/storage/core';
import logger from '@/utils/logger';

import { toInvite } from './invites';
import {
  checkPassword,
  hashPassword,
  isOutdated,
  noPassword,
  OLD_METHOD,
  type StoredPassword,
  TooManyPasswordChecksError,
} from './passwords';
import { toTeam, toUser } from './records';
import { type SignInCaller, takeTry } from './signInLimits';
import type {
  AuditRecord,
  EnrollmentTokenWithDigest,
  TeamInvite,
  TeamRecord,
  UserRecord,
} from './types';

export { createSessionStore } from './sessions';
export { rememberBrowser } from './signInLimits';

// What happens before a team is known: signing in, registering, and checking
// a key or a token. Also the work that covers every team.

export async function anyTeamExists(): Promise<boolean> {
  return (await Team.countDocuments({})) > 0;
}

export async function listTeamIds(): Promise<TeamId[]> {
  const teams = await Team.find().select('_id').lean();
  return teams.map(({ _id }) => toTeamId(_id));
}

export async function createTeam(
  team: Pick<TeamRecord, 'name' | 'collectorAuthenticationEnforced'>,
): Promise<TeamRecord> {
  return toTeam(await Team.create(team));
}

/** Also finds the key from before the last change, until it runs out. */
export async function findTeamByApiKey(
  apiKey: string,
  now: Date,
): Promise<TeamRecord | null> {
  const found = await Team.findOne({
    $or: [
      { apiKey },
      { previousApiKey: apiKey, previousApiKeyExpiresAt: { $gt: now } },
    ],
  });
  return found && toTeam(found);
}

const findUser = async (
  filter: mongoose.FilterQuery<IUser>,
): Promise<UserRecord | null> => {
  const found = await User.findOne(filter);
  return found && toUser(found);
};

export async function findUserById(id: string): Promise<UserRecord | null> {
  const _id = toObjectId(id);
  return _id && findUser({ _id });
}

export const findUserByAccessKey = (accessKey: string) =>
  findUser({ accessKey });

/** In any mix of upper and lower case. Addresses are stored in lower case. */
export const findUserByEmail = (email: string) =>
  findUser({ email: email.toLowerCase() });

export const findUserByOidcIdentity = (issuer: string, subject: string) =>
  findUser({ oidcIssuer: issuer, oidcSubject: subject });

/** Null when the user is linked to another identity, or does not exist. */
export async function linkUserOidcIdentityByEmail({
  email,
  issuer,
  name,
  subject,
}: {
  email: string;
  issuer: string;
  name?: string;
  subject: string;
}): Promise<UserRecord | null> {
  const linked = await User.findOneAndUpdate(
    {
      email: email.toLowerCase(),
      $or: [
        { oidcIssuer: { $exists: false }, oidcSubject: { $exists: false } },
        { oidcIssuer: issuer, oidcSubject: subject },
      ],
    },
    {
      $set: {
        oidcIssuer: issuer,
        oidcSubject: subject,
        ...(name != null ? { name } : {}),
      },
    },
    { new: true },
  );
  return linked && toUser(linked);
}

/**
 * Not with the search of the plug-in, which takes several spellings of one
 * address. Each of them would get tries of its own at the password.
 */
const findByEmail = (email: string) =>
  User.findOne({ email: email.toLowerCase() });

function storedPassword(user: UserDocument): StoredPassword | undefined {
  const hash = user.get('hash');
  const salt = user.get('salt');
  if (!hash || !salt) return undefined;
  return { hash, salt, method: user.get('passwordMethod') ?? OLD_METHOD };
}

const passwordFields = ({ hash, salt, method }: StoredPassword) => ({
  hash,
  salt,
  passwordMethod: method,
});

/**
 * The password was right. If its new hash cannot be stored, the user still
 * signs in, and the next sign-in tries again.
 */
async function replaceHash(
  userId: mongoose.Types.ObjectId,
  checked: StoredPassword,
  next: StoredPassword,
): Promise<void> {
  try {
    await User.updateOne(
      // Not if the password has been changed since it was checked.
      { _id: userId, hash: checked.hash, salt: checked.salt },
      { $set: passwordFields(next) },
      // The user changed nothing. And do not wait long for a locked record.
      { timestamps: false, maxTimeMS: 2_000 },
    );
  } catch (error) {
    logger.warn(
      {
        userId: userId.toString(),
        error: error instanceof Error ? error.name : 'unknown',
      },
      'The password hash was not replaced',
    );
  }
}

/**
 * `user` is false, and `error` says why, when the password is not right. Throws
 * TooManyPasswordChecksError when there are too many of these at once.
 *
 * With a `caller`, failures are counted, and TooManyFailedSignInsError is thrown
 * before any work on the password when there were too many.
 *
 * An unknown address, a user without a password and a damaged record get the
 * same answer as a wrong password, after about the same time.
 */
export async function authenticatePassword(
  email: string,
  password: string,
  caller?: SignInCaller,
): Promise<{ user: UserRecord | false; error?: Error }> {
  const incorrect = {
    user: false as const,
    error: new Error('Password or username is incorrect'),
  };
  // The body of a request can hold a number or a list here. Node would put the
  // number, which may be somebody's password, in the text of its error.
  if (typeof email !== 'string' || typeof password !== 'string')
    return incorrect;

  const giveBack = caller && (await takeTry(email, caller));
  let failed = false;
  try {
    const answer = await checkUser(email, password);
    failed = !answer;
    return answer ? { user: answer } : incorrect;
  } finally {
    // Being too busy, or an error of ours, is not a wrong password.
    if (!failed) await giveBack?.();
  }
}

/** False for a wrong password, and for an address that nobody has. */
async function checkUser(
  email: string,
  password: string,
): Promise<UserRecord | false> {
  const user = await findByEmail(email).select('+hash +salt +passwordMethod');
  const stored = user && storedPassword(user);
  if (!stored) {
    await checkPassword(password, noPassword());
    return false;
  }

  // Made beside the check, and before we know whether the password is right.
  // Otherwise the time would show which addresses still have an old hash.
  // The check comes first, so that it gets a place before the new hash does.
  const check = checkPassword(password, stored);
  const replacement = isOutdated(stored)
    ? hashPassword(password).catch(() => undefined)
    : undefined;
  let matches: boolean;
  try {
    ({ matches } = await check);
  } catch (error) {
    if (error instanceof TooManyPasswordChecksError) throw error;
    logger.error(
      { userId: user.id },
      'The stored password of this user is damaged, so they cannot sign in with it',
    );
    await checkPassword(password, noPassword());
    return false;
  }
  const next = await replacement;
  if (!matches) return false;
  if (next) await replaceHash(user._id, stored, next);
  return toUser(user);
}

type PasswordChange =
  /** The number that a session must have from now on. */
  | { changed: true; sessionVersion: number }
  | { changed: false; reason: 'wrong password' | 'no password' };

/**
 * Changes the password of somebody who is signed in and gives the present one,
 * and ends their sessions. Wrong ones count as failed sign-ins, and the same
 * errors are thrown as at a sign-in.
 */
export async function changeOwnPassword(
  { _id, email }: Pick<UserRecord, '_id' | 'email'>,
  present: string,
  next: string,
  caller: SignInCaller,
): Promise<PasswordChange> {
  const giveBack = await takeTry(email, caller);
  let failed = false;
  try {
    // A sign-in at the same moment may replace an old hash of the same password.
    // Then look again. After that, somebody else is changing it as well.
    for (let i = 0; i < 2; i++) {
      const user = await User.findById(_id).select(
        '+hash +salt +passwordMethod',
      );
      const stored = user && storedPassword(user);
      if (!stored) return { changed: false, reason: 'no password' };
      const { matches } = await checkPassword(present, stored);
      failed = !matches;
      if (failed) return { changed: false, reason: 'wrong password' };
      const updated = await User.findOneAndUpdate(
        { _id, hash: stored.hash, salt: stored.salt },
        {
          $set: passwordFields(await hashPassword(next)),
          $inc: { sessionVersion: 1 },
        },
        { new: true },
      );
      if (updated)
        return { changed: true, sessionVersion: updated.sessionVersion ?? 0 };
    }
    throw new Error('The password is being changed by somebody else');
  } finally {
    if (!failed) await giveBack();
  }
}

/**
 * Throws when the address is already registered, and TooManyPasswordChecksError
 * when there are too many passwords to hash at once.
 */
export async function registerUser(
  user: Pick<UserRecord, 'email' | 'role'> &
    Partial<Pick<UserRecord, 'name' | 'team' | 'lifecycleOperator'>>,
  password: string,
): Promise<UserRecord> {
  if (!password) throw new Error('No password was given');
  if (await findByEmail(user.email))
    throw new Error('A user with the given username is already registered');
  const stored = await hashPassword(password);
  return toUser(await new User({ ...user, ...passwordFields(stored) }).save());
}

/** Null for a token created before `after`. */
export async function findInviteByToken(
  token: string,
  after: Date,
): Promise<TeamInvite | null> {
  const found = await TeamInviteModel.findOne({
    token,
    createdAt: { $gt: after },
  });
  return found && toInvite(found);
}

/** The caller still has to check whether the token may be used. */
export async function findEnrollmentToken(
  digest: string,
): Promise<EnrollmentTokenWithDigest | null> {
  const found = await EnrollmentTokenModel.findOne({ digest }).select(
    '+digest',
  );
  return (
    found && found.toObject<EnrollmentTokenWithDigest>({ versionKey: false })
  );
}

/** Correlation ids are unique across teams. The caller compares the team. */
export async function findAudit(
  correlationId: string,
): Promise<AuditRecord | null> {
  return PrivilegedAudit.findOne({ correlationId }).lean();
}
