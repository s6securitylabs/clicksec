import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import {
  can,
  type UserRole,
} from '@hyperdx/common-utils/dist/governancePermissions';
import { z } from 'zod';

import { auditReason } from '@/governance/audit';
import {
  claimPreparedHotRetentionJob,
  publicHotRetentionJob,
} from '@/governance/hotRetentionAdmission';
import {
  inspectHotRetentionAttempt,
  readHotRetentionClock,
} from '@/governance/hotRetentionPhysical';
import { requeueObservedHotRetentionJob } from '@/governance/hotRetentionProgress';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import {
  assertTeamHoldProtection,
  inspectManagedHotProtection,
} from '@/governance/storageProtection';
import HotRetentionJob from '@/models/hotRetentionJob';
import { resolveManagedTeamStorage } from '@/services/provisioning/resolveManagedTeamStorage';
import { BaseError, StatusCode } from '@/utils/errors';
import { setBusinessContext } from '@/utils/instrumentation';

export interface HotRetentionActor {
  teamId: string;
  actorId: string;
  role: UserRole;
  parentCorrelationId?: string;
}
export const retentionJobBody = z
  .object({
    expectedVersion: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER - 1),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine(
        value => auditReason(value) === value,
        'Use a non-sensitive reason',
      ),
  })
  .strict();
export const retentionJobParams = z
  .object({ jobId: z.string().uuid() })
  .strict();
function authorize(
  actor: HotRetentionActor,
  permission: 'governance:manage' | 'audit:read',
) {
  setBusinessContext({ teamId: actor.teamId, userId: actor.actorId });
  if (!can(actor.role, permission))
    throw new BaseError(
      'Retention access denied',
      StatusCode.FORBIDDEN,
      true,
      'Your team role does not permit this operation',
    );
}
function unavailable(): never {
  throw new BaseError(
    'Retention storage unavailable',
    StatusCode.SERVICE_UNAVAILABLE,
    true,
    'Physical storage protection could not be observed; no deletion was authorized',
  );
}
function conflict(): never {
  throw new BaseError(
    'Retention state changed',
    StatusCode.CONFLICT,
    true,
    'Refresh and review the current policy or job version before retrying',
  );
}

export async function startTeamHotRetention(
  actor: HotRetentionActor,
  rawBody: unknown,
) {
  authorize(actor, 'governance:manage');
  const body = retentionJobBody.parse(rawBody);
  const policy = await ensureStoragePolicy(actor.teamId);
  if (
    policy.version !== body.expectedVersion ||
    policy.holds.length ||
    policy.mutation
  )
    conflict();
  let protection: Awaited<ReturnType<typeof assertTeamHoldProtection>>;
  let storage: Awaited<ReturnType<typeof resolveManagedTeamStorage>>;
  try {
    protection = await assertTeamHoldProtection(actor.teamId, actor.actorId);
    storage = await resolveManagedTeamStorage(actor.teamId);
    if (storage.database !== protection.hot.database) unavailable();
  } catch {
    unavailable();
  }
  const client = createNativeClient({
    url: storage.host,
    username: storage.username,
    password: storage.password,
    request_timeout: 30_000,
    log: { level: 127 },
  });
  try {
    const clock = await readHotRetentionClock(client, policy.hotRetentionDays);
    return await claimPreparedHotRetentionJob({
      teamId: actor.teamId,
      actorId: actor.actorId,
      role: actor.role,
      ...body,
      retentionDays: policy.hotRetentionDays,
      cutoffNanos: clock.cutoffNanos,
      authority: {
        host: storage.host,
        database: protection.hot.database,
        tables: protection.hot.tables,
      },
      ...(actor.parentCorrelationId
        ? { parentCorrelationId: actor.parentCorrelationId }
        : {}),
    });
  } finally {
    await client.close();
  }
}

export async function listTeamHotRetentionJobs(actor: HotRetentionActor) {
  authorize(actor, 'audit:read');
  const jobs = await HotRetentionJob.find({ teamId: actor.teamId })
    .sort({ createdAt: -1, jobId: -1 })
    .limit(50)
    .maxTimeMS(5000);
  return { jobs: jobs.map(publicHotRetentionJob) };
}

export async function readTeamHotRetentionJob(
  actor: HotRetentionActor,
  jobId: string,
) {
  authorize(actor, 'audit:read');
  z.string().uuid().parse(jobId);
  const job = await HotRetentionJob.findOne({ teamId: actor.teamId, jobId });
  if (!job)
    throw new BaseError(
      'Retention job missing',
      StatusCode.NOT_FOUND,
      true,
      'Retention job not found',
    );
  return publicHotRetentionJob(job);
}

export async function reconcileTeamHotRetentionJob(
  actor: HotRetentionActor,
  jobId: string,
  rawBody: unknown,
) {
  authorize(actor, 'governance:manage');
  z.string().uuid().parse(jobId);
  const body = retentionJobBody.parse(rawBody);
  const job = await HotRetentionJob.findOne({
    teamId: actor.teamId,
    jobId,
  }).select('+authority');
  if (!job)
    throw new BaseError(
      'Retention job missing',
      StatusCode.NOT_FOUND,
      true,
      'Retention job not found',
    );
  if (
    job.version !== body.expectedVersion ||
    job.status !== 'reconciliation-required'
  )
    conflict();
  const storage = await resolveManagedTeamStorage(actor.teamId);
  if (
    storage.database !== job.authority.database ||
    storage.host !== job.authority.host
  )
    unavailable();
  const step = job.steps.find(value => value.state !== 'complete');
  if (!step)
    return requeueObservedHotRetentionJob(
      {
        teamId: actor.teamId,
        actorId: actor.actorId,
        role: actor.role,
        ...body,
      },
      jobId,
      undefined,
    );
  const table = job.authority.tables.find(value => value.name === step?.table);
  if (step?.state === 'planned') {
    const protection = await inspectManagedHotProtection(actor.teamId);
    if (
      protection.database !== job.authority.database ||
      protection.tables.length !== job.authority.tables.length ||
      job.authority.tables.some(
        expected =>
          !protection.tables.some(
            current =>
              current.name === expected.name && current.uuid === expected.uuid,
          ),
      )
    )
      unavailable();
    return requeueObservedHotRetentionJob(
      {
        teamId: actor.teamId,
        actorId: actor.actorId,
        role: actor.role,
        ...body,
      },
      jobId,
      undefined,
    );
  }
  if (!step || step.state !== 'submitted' || !step.validUntilNanos || !table)
    conflict();
  const client = createNativeClient({
    url: storage.host,
    username: storage.username,
    password: storage.password,
    request_timeout: 30_000,
    log: { level: 127 },
  });
  try {
    const receipt = await inspectHotRetentionAttempt(client, {
      database: job.authority.database,
      table: step.table,
      tableUuid: table.uuid,
      jobId,
      attemptId: step.attemptId,
      cutoffNanos: job.cutoffNanos,
      validUntilNanos: step.validUntilNanos,
    });
    return await requeueObservedHotRetentionJob(
      {
        teamId: actor.teamId,
        actorId: actor.actorId,
        role: actor.role,
        ...body,
      },
      jobId,
      receipt,
    );
  } finally {
    await client.close();
  }
}
