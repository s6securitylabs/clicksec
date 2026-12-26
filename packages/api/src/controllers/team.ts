import { TeamClickHouseSettingsUpdate } from '@hyperdx/common-utils/dist/types';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';

import * as config from '@/config';
import type { ObjectId } from '@/models';
import { teamIdOf } from '@/storage/core';
import { listDashboardTags, listSavedSearchTags } from '@/storage/dashboards';
import type { TeamRecord } from '@/storage/teams';
import * as teams from '@/storage/teams';
import {
  anyTeamExists,
  createTeam as storeTeam,
  findEnrollmentToken,
  findTeamByApiKey,
} from '@/storage/teams/allTeams';

export function getTeamInviteUrl(token: string) {
  return `${config.FRONTEND_URL}/join-team?token=${token}`;
}

const LOCAL_APP_TEAM_ID = '_local_team_';
export const LOCAL_APP_TEAM = {
  _id: new mongoose.Types.ObjectId(LOCAL_APP_TEAM_ID),
  id: LOCAL_APP_TEAM_ID,
  name: 'Local App Team',
  // Placeholder keys
  hookId: uuidv4(),
  apiKey: uuidv4(),
  collectorAuthenticationEnforced: false,
  isMetricsSeriesTableEnabled: false,
  toJSON() {
    return this;
  },
};

export async function isTeamExisting() {
  if (config.IS_LOCAL_APP_MODE) {
    return true;
  }

  return anyTeamExists();
}

export async function createTeam({
  name,
  collectorAuthenticationEnforced = true,
}: {
  name: string;
  collectorAuthenticationEnforced?: boolean;
}) {
  if (await isTeamExisting()) {
    throw new Error('Team already exists');
  }

  return storeTeam({ name, collectorAuthenticationEnforced });
}

export async function getTeam(
  id: string | ObjectId,
): Promise<TeamRecord | null> {
  if (config.IS_LOCAL_APP_MODE) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    return LOCAL_APP_TEAM as any;
  }

  return teams.getTeam(teamIdOf(id));
}

export async function getTeamByApiKey(apiKey: string, now = new Date()) {
  if (config.IS_LOCAL_APP_MODE) {
    return LOCAL_APP_TEAM;
  }

  return findTeamByApiKey(apiKey, now);
}

export class ApiKeyRotationInProgressError extends Error {
  constructor() {
    super('API key rotation grace period is active');
    this.name = 'ApiKeyRotationInProgressError';
  }
}

export async function rotateTeamApiKey(
  teamId: ObjectId,
  gracePeriodMinutes = 60,
  now = new Date(),
) {
  const team = teamIdOf(teamId);
  const current = await teams.getTeam(team);
  if (current == null) throw new Error('Team not found');
  if (
    current.previousApiKeyExpiresAt != null &&
    current.previousApiKeyExpiresAt > now
  ) {
    throw new ApiKeyRotationInProgressError();
  }

  const rotated = await teams.replaceApiKey(
    team,
    {
      expected: current.apiKey,
      next: uuidv4(),
      previousExpiresAt: new Date(
        now.getTime() + gracePeriodMinutes * 60 * 1000,
      ),
    },
    now,
  );
  if (rotated == null) {
    throw new ApiKeyRotationInProgressError();
  }
  return rotated;
}

const ENROLLMENT_DIGEST_DOMAIN = 'clicksec:opamp-enrollment:v1\0';
const ENROLLMENT_PREFIX_LENGTH = 10;

const enrollmentDigest = (rawToken: string): Buffer =>
  crypto
    .createHmac('sha256', config.EXPRESS_SESSION_SECRET)
    .update(ENROLLMENT_DIGEST_DOMAIN)
    .update(rawToken)
    .digest();

export async function issueEnrollmentToken({
  teamId,
  instanceUid,
  role,
  expiresInMinutes,
  createdBy,
  now = new Date(),
}: {
  teamId: ObjectId;
  instanceUid: string;
  role?: 'edge' | 'gateway';
  expiresInMinutes: number;
  createdBy: ObjectId;
  now?: Date;
}) {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const token = await teams.createEnrollmentToken(teamIdOf(teamId), {
    instanceUid,
    role,
    digest: enrollmentDigest(rawToken).toString('hex'),
    prefix: rawToken.slice(0, ENROLLMENT_PREFIX_LENGTH),
    expiresAt: new Date(now.getTime() + expiresInMinutes * 60 * 1000),
    createdBy,
  });
  return { token, rawToken };
}

export async function authenticateEnrollmentToken(
  rawToken: string,
  instanceUid: string,
  suppliedRole: unknown,
  now = new Date(),
) {
  const presentedDigest = enrollmentDigest(rawToken);
  const enrollmentRecord = await findEnrollmentToken(
    presentedDigest.toString('hex'),
  );
  if (enrollmentRecord == null) return undefined;

  const storedDigest = Buffer.from(enrollmentRecord.digest, 'hex');
  const digestMatches =
    storedDigest.length === presentedDigest.length &&
    crypto.timingSafeEqual(storedDigest, presentedDigest);
  if (
    !digestMatches ||
    enrollmentRecord.revokedAt != null ||
    enrollmentRecord.expiresAt <= now ||
    enrollmentRecord.instanceUid !== instanceUid ||
    (enrollmentRecord.role != null &&
      suppliedRole != null &&
      enrollmentRecord.role !== suppliedRole)
  ) {
    return undefined;
  }
  return enrollmentRecord;
}

export const listEnrollmentTokens = (teamId: ObjectId) =>
  teams.listEnrollmentTokens(teamIdOf(teamId));

export const revokeEnrollmentToken = (
  teamId: ObjectId,
  tokenId: string,
  now = new Date(),
) => teams.revokeEnrollmentToken(teamIdOf(teamId), tokenId, now);

export const markEnrollmentTokenUsed = (
  teamId: ObjectId | string,
  tokenId: ObjectId,
  now = new Date(),
) => teams.markEnrollmentTokenUsed(teamIdOf(teamId), tokenId.toString(), now);

export const setTeamName = (teamId: ObjectId, name: string) =>
  teams.setTeamName(teamIdOf(teamId), name);

export const updateTeamClickhouseSettings = (
  teamId: ObjectId,
  settings: TeamClickHouseSettingsUpdate,
) => teams.updateTeamSettings(teamIdOf(teamId), settings);

export async function getTags(teamId: ObjectId) {
  const [dashboardTags, savedSearchTags] = await Promise.all([
    listDashboardTags(teamIdOf(teamId)),
    listSavedSearchTags(teamIdOf(teamId)),
  ]);

  return [...new Set([...dashboardTags, ...savedSearchTags])];
}
