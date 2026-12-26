import mongoose from 'mongoose';

import type { IHotRetentionJob } from '@/models/hotRetentionJob';
import StoragePolicy from '@/models/storagePolicy';
import { auditExists } from '@/storage/teams';
import { setBusinessContext } from '@/utils/instrumentation';

/** Audit and policy must remain attached to this exact all-signal job in the
 * same majority transaction as its transition; a lease alone is insufficient.
 */
export async function assertHotRetentionAuthority(
  job: IHotRetentionJob,
  session: mongoose.ClientSession,
) {
  setBusinessContext({ teamId: job.teamId, userId: job.actorId });
  const policy = await StoragePolicy.exists({
    teamId: job.teamId,
    version: job.policyVersion,
    'mutation.id': job.jobId,
    'mutation.signal': 'all',
    'holds.0': { $exists: false },
  }).session(session);
  const audit = await auditExists(
    job.teamId,
    {
      correlationId: job.correlationId,
      actorId: job.actorId,
      operation: 'storage.retention.run',
      resourceId: job.jobId,
      outcome: 'pending',
    },
    session,
  );
  if (!policy || !audit)
    throw new Error('Retention policy or audit authority is unavailable');
}
