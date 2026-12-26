import { z } from 'zod';

import {
  claimArchiveExpiryJob,
  completeArchiveExpiryJob,
  journalArchiveExpiryStep,
  recordArchiveExpiryStep,
} from '@/governance/archiveExpiryJobStore';
import { submitExactArchiveVersionExpiry } from '@/governance/archiveExpiryPhysical';
import { markArchiveExpiryUnresolved } from '@/governance/archiveExpiryRecovery';
import { productionLakeConfigurationFromEnvironment } from '@/lake/productionLakeReader';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import {
  getCounter,
  setBusinessContext,
  withSpan,
} from '@/utils/instrumentation';

const runs = getCounter('hyperdx.governance.archive_expiry_runs', {
  description: 'Journaled exact-original expiry worker outcomes.',
});

/** The durable submitted pin precedes effects. Takeover uses the same immutable
 * VersionID, independently observes absence, and skips completed steps.
 */
export async function runArchiveExpiryJob(
  teamId: string,
  jobId: string,
  workerId: string,
  options: { signal?: AbortSignal } = {},
) {
  z.string()
    .regex(/^[a-f0-9]{24}$/)
    .parse(teamId);
  z.string().uuid().parse(jobId);
  z.string().uuid().parse(workerId);
  if (options.signal?.aborted) return;
  return withSpan(
    'governance.archive_expiry.run',
    async span => {
      const claimed = await claimArchiveExpiryJob(teamId, jobId, workerId);
      if (claimed == null) return;
      const { leaseToken } = claimed;
      setBusinessContext({ teamId, userId: claimed.actorId });
      span.setAttribute('hyperdx.archive_expiry.job_id', jobId);
      const heartbeat = setInterval(() => {
        const now = new Date();
        void ArchiveExpiryJob.updateOne(
          {
            teamId,
            jobId,
            workerId,
            leaseToken,
            status: 'running',
            workerUntil: { $gt: now },
          },
          { $set: { workerUntil: new Date(now.getTime() + 60000) } },
          { writeConcern: { w: 'majority' } },
        ).catch(() => undefined);
      }, 10000);
      heartbeat.unref();
      try {
        const configuration = productionLakeConfigurationFromEnvironment();
        if (
          configuration.catalogUrl ||
          configuration.storageEndpoint !== claimed.authority.endpoint ||
          configuration.storageBucket !== claimed.authority.bucket
        )
          throw new Error('Original archive storage binding changed');
        for (;;) {
          if (options.signal?.aborted) return;
          const job = await ArchiveExpiryJob.findOne({
            teamId,
            jobId,
            workerId,
            leaseToken,
            status: 'running',
            workerUntil: { $gt: new Date() },
          })
            .select('+authority +workerId +workerUntil')
            .read('primary')
            .readConcern('majority')
            .maxTimeMS(5000)
            .orFail();
          const step = job.steps.find(value => value.state !== 'complete');
          if (step == null) {
            await completeArchiveExpiryJob(teamId, jobId, workerId, leaseToken);
            runs.add(1, { outcome: 'complete' });
            return;
          }
          // Reaffirm the exact authority and lease even for a submitted takeover.
          await journalArchiveExpiryStep(
            teamId,
            jobId,
            workerId,
            step.index,
            leaseToken,
          );
          if (options.signal?.aborted) return;
          if (
            !(await submitExactArchiveVersionExpiry(
              configuration,
              job.authority,
              step.index,
            ))
          )
            throw new Error('Original archive absence is unconfirmed');
          if (options.signal?.aborted) return;
          await recordArchiveExpiryStep(
            teamId,
            jobId,
            workerId,
            step.index,
            leaseToken,
          );
        }
      } catch (error) {
        runs.add(1, { outcome: 'reconciliation-required' });
        await markArchiveExpiryUnresolved(
          teamId,
          jobId,
          workerId,
          leaseToken,
        ).catch(() => undefined);
        throw error;
      } finally {
        clearInterval(heartbeat);
      }
    },
    { attributes: { 'hyperdx.team.id': teamId } },
  );
}
