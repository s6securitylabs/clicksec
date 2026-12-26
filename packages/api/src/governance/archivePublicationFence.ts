import { randomUUID } from 'node:crypto';

import type { ClientSession } from 'mongoose';
import { z } from 'zod';

import StoragePolicy from '@/models/storagePolicy';
import { setBusinessContext } from '@/utils/instrumentation';

/** Shared by small and native publication. Call within a majority transaction,
 * before reference publication, to serialize with holds and destructive work.
 */
export async function fenceArchivePublication(
  teamId: string,
  session: ClientSession,
) {
  z.string()
    .regex(/^[a-f0-9]{24}$/)
    .parse(teamId);
  setBusinessContext({ teamId });
  if (!session.inTransaction())
    throw new Error('Archive publication requires a durable transaction');
  const policy = await StoragePolicy.updateOne(
    {
      teamId,
      mutation: { $exists: false },
    },
    { $set: { archivePublicationNonce: randomUUID() } },
    { session },
  );
  if (policy.matchedCount !== 1)
    throw new Error('Archive publication policy is missing or fenced');
}
