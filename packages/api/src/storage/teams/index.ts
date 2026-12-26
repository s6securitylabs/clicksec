// The functions the rest of the app may call for one team: the team itself, its
// members, invitations, enrollment tokens and privileged audit. What has to
// happen before the team is known, such as signing in, is in allTeams.ts.

export {
  addPendingAudit,
  auditExists,
  finishAudit,
  finishedAuditExists,
  listAudits,
} from './audits';
export {
  createEnrollmentToken,
  listEnrollmentTokens,
  markEnrollmentTokenUsed,
  revokeEnrollmentToken,
} from './enrollmentTokens';
export {
  createInvite,
  deleteInvite,
  findInviteByEmail,
  listInvites,
} from './invites';
export {
  advanceRoleVersion,
  getTeam,
  replaceApiKey,
  setTeamName,
  teamExists,
  updateTeamSettings,
} from './teams';
export type {
  AuditIntent,
  AuditRecord,
  EnrollmentToken,
  TeamInvite,
  TeamRecord,
  UserRecord,
} from './types';
export { DuplicateInviteError } from './types';
export {
  addUserToTeam,
  countOwners,
  deleteUser,
  getUser,
  hasPassword,
  listUsers,
  replaceAccessKey,
  setUserRole,
} from './users';
