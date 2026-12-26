import CoreModel from '@/models/singleNodeHotStorage';
import type { CoreStorage } from '@/services/singleNodeHotContract';
import type { Db, TeamId } from '@/storage/core';

/**
 * Where the installation keeps a team's events, and for how long, exactly as it
 * is stored. Check it before use. Null when the team has none.
 */
export async function getHotStorage(team: TeamId, db?: Db): Promise<unknown> {
  const query = CoreModel.findOne({ teamId: team }).maxTimeMS(5000).lean();
  if (db) query.session(db);
  else query.readConcern('majority');
  const stored = await query;
  return stored && stored.value;
}

/** Fails when the team already has one. */
export async function createHotStorage(
  team: TeamId,
  value: CoreStorage,
): Promise<void> {
  await CoreModel.create([{ teamId: team, value }], {
    writeConcern: { w: 'majority' },
  });
}

/** Put `next` in its place. False when it has changed since it was read. */
export async function replaceHotStorage(
  team: TeamId,
  read: CoreStorage,
  next: CoreStorage,
  db?: Db,
): Promise<boolean> {
  const { modifiedCount } = await CoreModel.updateOne(
    {
      teamId: team,
      'value.revision': read.revision,
      'value.capabilityId': read.capabilityId,
      'value.installationId': read.installationId,
    },
    { $set: { value: next } },
    db ? { session: db } : { writeConcern: { w: 'majority' } },
  );
  return modifiedCount === 1;
}
