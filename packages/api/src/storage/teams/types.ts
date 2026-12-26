import type mongoose from 'mongoose';

import type { IEnrollmentToken } from '@/models/enrollmentToken';
import type { IPrivilegedAudit } from '@/models/privilegedAudit';
import type { ITeam } from '@/models/team';
import type { IUser } from '@/models/user';

// Records keep today's field names. `_id` and links to other records are still
// ObjectId values, because the areas that have not moved yet search with them.

type ObjectId = mongoose.Types.ObjectId;

export interface TeamRecord extends ITeam {
  id: string;
}

/** Never holds the password hash or its salt. */
export interface UserRecord extends IUser {
  id: string;
}

export interface TeamInvite {
  _id: ObjectId;
  teamId: ObjectId;
  name?: string;
  email: string;
  role?: UserRecord['role'];
  token: string;
  createdAt: Date;
  updatedAt: Date;
}

/** The digest is left out. Only a sign-in with the token itself reads it. */
export type EnrollmentToken = Omit<IEnrollmentToken, 'digest'>;
export type EnrollmentTokenWithDigest = IEnrollmentToken;

export type AuditRecord = IPrivilegedAudit;
export type AuditIntent = Omit<
  AuditRecord,
  'createdAt' | 'updatedAt' | 'outcome' | 'statusCode' | 'completedAt'
>;

export class DuplicateInviteError extends Error {
  constructor() {
    super('This address already has an invitation');
    this.name = 'DuplicateInviteError';
  }
}
