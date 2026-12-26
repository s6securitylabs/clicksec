import mongoose, { type ClientSession } from 'mongoose';
import { z } from 'zod';

import StoragePolicy from '@/models/storagePolicy';
import { setBusinessContext } from '@/utils/instrumentation';

/** Written by a feature that has been removed. Nothing writes to them now. */
const LEFTOVER_COLLECTIONS = [
  'nativearchivemanifests',
  'nativearchiveproviderbindings',
  'nativearchiveproducerintents',
] as const;

/**
 * Refuses a legal hold for a team that has records from the old Iceberg
 * archive. The Iceberg catalog can expire those snapshots, and a hold cannot
 * stop it. The records stay after the destination is removed, so looking at
 * current pipelines is not enough.
 */
export async function assertNoLeftoverNativeArchive(
  teamId: string,
  session?: ClientSession,
) {
  z.string()
    .regex(/^[a-f0-9]{24}$/)
    .parse(teamId);
  setBusinessContext({ teamId });
  if (session && !session.inTransaction())
    throw new Error('Native archive check requires a policy transaction');
  const team = new mongoose.Types.ObjectId(teamId);
  // One at a time: a transaction cannot run operations in parallel.
  for (const name of LEFTOVER_COLLECTIONS) {
    const record = await StoragePolicy.db.collection(name).findOne(
      { team },
      {
        projection: { _id: 1 },
        maxTimeMS: 5000,
        ...(session
          ? { session }
          : {
              readPreference: 'primary' as const,
              readConcern: { level: 'majority' as const },
            }),
      },
    );
    if (record)
      throw new Error(
        'Native catalog snapshot retention protection is unavailable',
      );
  }
}
