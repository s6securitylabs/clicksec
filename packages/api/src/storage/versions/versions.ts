import type { FilterQuery } from 'mongoose';

import { VersionHistoryModel } from '@/models/versionHistoryRecord';
import type { Db, TeamId } from '@/storage/core';

import type {
  NewVersion,
  VersionedRecord,
  VersionKind,
  VersionOf,
} from './types';

const ofRecord = (team: TeamId, { kind, id }: VersionedRecord) => ({
  team,
  entityKind: kind,
  entityId: id,
});

/**
 * Store what a record was before and after a change. Pass the transaction that
 * makes the change, so that neither is saved without the other. Fails when the
 * record already has this version.
 */
export async function addVersion(
  team: TeamId,
  version: NewVersion,
  db: Db,
): Promise<void> {
  await VersionHistoryModel.create([{ team, ...version }], { session: db });
}

/** Exactly as it is stored. Null when the team has no such version. */
export async function getVersion<K extends VersionKind>(
  team: TeamId,
  record: VersionedRecord<K>,
  version: number,
): Promise<VersionOf<K> | null> {
  return VersionHistoryModel.findOne({
    ...ofRecord(team, record),
    version,
  }).lean<VersionOf<K>>();
}

/** Newest first, exactly as they are stored. Routes send them as they are. */
export async function listVersions<K extends VersionKind>(
  team: TeamId,
  record: VersionedRecord<K>,
  limit?: number,
): Promise<VersionOf<K>[]> {
  const query = VersionHistoryModel.find(ofRecord(team, record)).sort({
    version: -1,
  });
  if (limit != null) query.limit(limit);
  return query.lean<VersionOf<K>[]>();
}

/** The changes after a moment, oldest first. */
export async function listVersionsAfter<K extends VersionKind>(
  team: TeamId,
  record: VersionedRecord<K>,
  after: Date,
): Promise<Pick<VersionOf<K>, 'at' | 'before' | 'after'>[]> {
  return VersionHistoryModel.find({
    ...ofRecord(team, record),
    at: { $gt: after },
  })
    .select('at before after')
    .sort({ version: 1 })
    .lean<Pick<VersionOf<K>, 'at' | 'before' | 'after'>[]>();
}

/**
 * How many of a pipeline's versions, up to this one, prove that it was off:
 * version 1 as the record of its creation, and each later one as a change from
 * off to off.
 */
export async function countVersionsOff(
  team: TeamId,
  pipelineId: string,
  upTo: number,
  db?: Db,
): Promise<number> {
  const filter: FilterQuery<unknown> = {
    ...ofRecord(team, { kind: 'pipeline', id: pipelineId }),
    'after.enabled': false,
    $or: [
      { version: 1, 'before.tombstone': true },
      { version: { $gt: 1, $lte: upTo }, 'before.enabled': false },
    ],
  };
  return VersionHistoryModel.countDocuments(filter).session(db ?? null);
}
