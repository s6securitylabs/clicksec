import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { z } from 'zod';

import {
  claimHotRetentionJob,
  completeHotRetentionJob,
} from '@/governance/hotRetentionJobStore';
import { submitHotRetentionStep } from '@/governance/hotRetentionJournal';
import {
  inspectHotRetentionAttempt,
  readHotRetentionClock,
  submitPhysicalHotRetention,
} from '@/governance/hotRetentionPhysical';
import {
  markHotRetentionUnresolved,
  recordHotRetentionStep,
} from '@/governance/hotRetentionProgress';
import { inspectManagedHotProtection } from '@/governance/storageProtection';
import HotRetentionJob from '@/models/hotRetentionJob';
import { resolveManagedTeamStorage } from '@/services/provisioning/resolveManagedTeamStorage';
import {
  getCounter,
  setBusinessContext,
  withSpan,
} from '@/utils/instrumentation';

const runs = getCounter('hyperdx.governance.hot_retention_runs', {
  description: 'Protected hot-retention worker outcomes.',
});

/** One durable owner, serial table intents, and one external submission per
 * attempt. Takeover inspects any submitted attempt before issuing another.
 */
export async function runHotRetentionJob(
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
  return withSpan(
    'governance.hot_retention.run',
    async span => {
      const claimed = await claimHotRetentionJob(teamId, jobId, workerId);
      if (!claimed) return;
      setBusinessContext({ teamId, userId: claimed.actorId });
      span.setAttribute('hyperdx.retention.job_id', jobId);
      const heartbeat = setInterval(() => {
        const now = new Date();
        void HotRetentionJob.updateOne(
          {
            teamId,
            jobId,
            workerId,
            status: 'running',
            workerUntil: { $gt: now },
          },
          {
            $set: { workerUntil: new Date(now.getTime() + 60_000) },
          },
          { writeConcern: { w: 'majority' } },
        ).catch(() => undefined);
      }, 10_000);
      heartbeat.unref();
      let client: ReturnType<typeof createNativeClient> | undefined;
      try {
        const [storage, protection] = await Promise.all([
          resolveManagedTeamStorage(teamId),
          inspectManagedHotProtection(teamId),
        ]);
        if (
          storage.host !== claimed.authority.host ||
          storage.database !== claimed.authority.database ||
          protection.database !== claimed.authority.database ||
          protection.tables.length !== claimed.authority.tables.length ||
          claimed.authority.tables.some(
            table =>
              !protection.tables.some(
                observed =>
                  observed.name === table.name && observed.uuid === table.uuid,
              ),
          )
        )
          throw new Error('Retention physical authority changed');
        client = createNativeClient({
          url: storage.host,
          username: storage.username,
          password: storage.password,
          request_timeout: 30_000,
          log: { level: 127 },
        });
        for (;;) {
          if (options.signal?.aborted) return;
          const job = await HotRetentionJob.findOne({
            teamId,
            jobId,
            workerId,
            status: 'running',
            workerUntil: { $gt: new Date() },
          })
            .select('+authority')
            .orFail();
          const step = job.steps.find(value => value.state !== 'complete');
          if (!step) {
            await completeHotRetentionJob(teamId, jobId, workerId);
            runs.add(1, { outcome: 'complete' });
            return;
          }
          const table = job.authority.tables.find(
            value => value.name === step.table,
          );
          if (!table)
            throw new Error('Retention table authority is unavailable');
          let validUntilNanos = step.validUntilNanos;
          if (step.state === 'planned') {
            validUntilNanos = (
              await readHotRetentionClock(client, job.retentionDays)
            ).validUntilNanos;
            if (options.signal?.aborted) return;
            await submitHotRetentionStep(
              teamId,
              jobId,
              workerId,
              step.table,
              step.attemptId,
              validUntilNanos,
            );
            if (options.signal?.aborted) return;
            // An error here may mean the write happened. The journal is already
            // committed, so only observation may decide its next transition.
            try {
              await submitPhysicalHotRetention(client, {
                database: job.authority.database,
                table: step.table,
                tableUuid: table.uuid,
                cutoffNanos: job.cutoffNanos,
                validUntilNanos,
                jobId,
                attemptId: step.attemptId,
              });
            } catch {
              runs.add(1, { outcome: 'acknowledgement-uncertain' });
            }
          }
          if (!validUntilNanos)
            throw new Error('Retention submitted attempt lost its deadline');
          const receipt = await inspectHotRetentionAttempt(client, {
            database: job.authority.database,
            table: step.table,
            tableUuid: table.uuid,
            cutoffNanos: job.cutoffNanos,
            validUntilNanos,
            jobId,
            attemptId: step.attemptId,
          });
          if (receipt.state === 'unresolved' || receipt.expiredRows !== '0') {
            await markHotRetentionUnresolved(teamId, jobId, workerId);
            runs.add(1, { outcome: 'reconciliation-required' });
            return;
          }
          await recordHotRetentionStep(
            teamId,
            jobId,
            workerId,
            step.attemptId,
            receipt,
          );
        }
      } catch (error) {
        runs.add(1, { outcome: 'worker-error' });
        // Never remove a fence after an observation/audit outage. If ownership
        // changed, the majority journal refuses this transition as well.
        await markHotRetentionUnresolved(teamId, jobId, workerId).catch(
          () => undefined,
        );
        throw error;
      } finally {
        clearInterval(heartbeat);
        if (client) await client.close();
      }
    },
    { attributes: { 'hyperdx.team.id': teamId } },
  );
}
