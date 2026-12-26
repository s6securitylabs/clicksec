import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { can } from '@hyperdx/common-utils/dist/governancePermissions';

import {
  cancelObservedHotRetentionJob,
  hotRetentionCancellationAttempts,
} from '@/governance/hotRetentionCancellation';
import { observeHotRetentionDrain } from '@/governance/hotRetentionDrain';
import {
  type HotRetentionActor,
  retentionJobBody,
  retentionJobParams,
} from '@/governance/hotRetentionJobs';
import HotRetentionJob from '@/models/hotRetentionJob';
import { resolveManagedTeamStorage } from '@/services/provisioning/resolveManagedTeamStorage';
import { BaseError, StatusCode } from '@/utils/errors';
import { setBusinessContext, withSpan } from '@/utils/instrumentation';

function conflict(): never {
  throw new BaseError(
    'Retention cancellation remains fenced',
    StatusCode.CONFLICT,
    true,
    'An original request is active or its mutation is unfinished or unknown; retry after it drains',
  );
}
function unavailable(): never {
  throw new BaseError(
    'Original retention storage is unavailable',
    StatusCode.SERVICE_UNAVAILABLE,
    true,
    'The original private storage endpoint is unavailable or changed; its fence remains',
  );
}

export async function cancelTeamHotRetentionJob(
  actor: HotRetentionActor,
  jobId: string,
  rawBody: unknown,
) {
  setBusinessContext({ teamId: actor.teamId, userId: actor.actorId });
  if (!can(actor.role, 'governance:manage'))
    throw new BaseError(
      'Forbidden',
      StatusCode.FORBIDDEN,
      true,
      'Owner or admin role is required',
    );
  const body = retentionJobBody.parse(rawBody);
  retentionJobParams.parse({ jobId });
  return withSpan('governance.hot_retention.cancel', async span => {
    span.setAttribute('hyperdx.retention.job_id', jobId);
    const job = await HotRetentionJob.findOne({
      teamId: actor.teamId,
      jobId,
    }).select('+authority +workerId +workerUntil');
    if (!job)
      throw new BaseError(
        'Retention job not found',
        StatusCode.NOT_FOUND,
        true,
        'This retention job is unavailable for the authenticated team',
      );
    if (
      job.version !== body.expectedVersion ||
      job.status !== 'reconciliation-required' ||
      job.workerId ||
      job.workerUntil
    )
      conflict();
    const storage = await resolveManagedTeamStorage(actor.teamId);
    if (
      !job.authority ||
      storage.host !== job.authority.host ||
      storage.database !== job.authority.database
    )
      unavailable();
    const attempts = hotRetentionCancellationAttempts(job);
    span.setAttribute('hyperdx.retention.attempt_count', attempts.length);
    if (attempts.length) {
      const client = createNativeClient({
        url: storage.host,
        username: storage.username,
        password: storage.password,
        request_timeout: 5000,
      });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45_000);
      try {
        for (const attempt of attempts) {
          controller.signal.throwIfAborted();
          if (
            !(await observeHotRetentionDrain(
              client,
              attempt,
              controller.signal,
            ))
          )
            conflict();
        }
        controller.signal.throwIfAborted();
      } finally {
        clearTimeout(timer);
        await client.close();
      }
    }
    return cancelObservedHotRetentionJob(
      {
        teamId: actor.teamId,
        actorId: actor.actorId,
        role: actor.role,
        expectedVersion: body.expectedVersion,
        reason: body.reason,
      },
      jobId,
      { host: storage.host, attempts },
    );
  });
}
