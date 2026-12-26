import type { TeamClickHouseSettingsUpdate } from '@hyperdx/common-utils/dist/types';

import Team from '@/models/team';
import type { Db, TeamId } from '@/storage/core';

import { toTeam } from './records';
import type { TeamRecord } from './types';

export async function getTeam(
  team: TeamId,
  db?: Db,
): Promise<TeamRecord | null> {
  const found = await Team.findOne({ _id: team }, null, { session: db });
  return found && toTeam(found);
}

export async function teamExists(team: TeamId): Promise<boolean> {
  return (await Team.exists({ _id: team })) != null;
}

export async function setTeamName(
  team: TeamId,
  name: string,
): Promise<TeamRecord | null> {
  const updated = await Team.findByIdAndUpdate(team, { name }, { new: true });
  return updated && toTeam(updated);
}

/** Null removes a setting, and one that is left out stays as it is. */
export async function updateTeamSettings(
  team: TeamId,
  settings: TeamClickHouseSettingsUpdate,
): Promise<TeamRecord | null> {
  const entries = Object.entries(settings);
  const $set = Object.fromEntries(entries.filter(([, value]) => value != null));
  const $unset = Object.fromEntries(
    entries.filter(([, value]) => value === null).map(([key]) => [key, '']),
  );
  const updated = await Team.findByIdAndUpdate(
    team,
    {
      ...(Object.keys($set).length > 0 && { $set }),
      ...(Object.keys($unset).length > 0 && { $unset }),
    },
    { new: true },
  );
  return updated && toTeam(updated);
}

/**
 * Replace the ingestion key and keep the old one working until
 * `previousExpiresAt`. Null when the key is no longer `expected`, or when an
 * earlier one is still in use.
 */
export async function replaceApiKey(
  team: TeamId,
  keys: { expected: string; next: string; previousExpiresAt: Date },
  now: Date,
): Promise<TeamRecord | null> {
  const updated = await Team.findOneAndUpdate(
    {
      _id: team,
      apiKey: keys.expected,
      $or: [
        { previousApiKeyExpiresAt: { $exists: false } },
        { previousApiKeyExpiresAt: { $lte: now } },
      ],
    },
    {
      $set: {
        apiKey: keys.next,
        previousApiKey: keys.expected,
        previousApiKeyExpiresAt: keys.previousExpiresAt,
      },
    },
    { new: true },
  );
  return updated && toTeam(updated);
}

/**
 * Every change of a role or an owner starts with this, inside its transaction.
 * Two of them at once then touch the same record, and one has to start again
 * and read what the other did. Null when the team does not exist, or is not at
 * the `expected` version.
 */
export async function advanceRoleVersion(
  team: TeamId,
  db: Db,
  expected?: number,
): Promise<TeamRecord | null> {
  const updated = await Team.findOneAndUpdate(
    {
      _id: team,
      ...(expected === 0
        ? {
            $or: [
              { governanceRoleVersion: 0 },
              { governanceRoleVersion: { $exists: false } },
            ],
          }
        : expected != null && { governanceRoleVersion: expected }),
    },
    { $inc: { governanceRoleVersion: 1 } },
    { session: db, new: true },
  );
  return updated && toTeam(updated);
}
