import { randomUUID } from 'node:crypto';

import {
  can,
  effectiveRole,
} from '@hyperdx/common-utils/dist/governancePermissions';
import mongoose from 'mongoose';
import { z } from 'zod';

import { auditReason } from '@/governance/audit';
import {
  inspectHotRetentionAttempt,
  submitPhysicalHotRetention,
} from '@/governance/hotRetentionPhysical';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import {
  assertCorePolicyAvailable,
  coreProfile,
  type CoreStorage,
  retentionSeconds,
} from '@/services/singleNodeHotContract';
import {
  assertCoreInventory,
  coreUnavailable,
  observeCorePhysical,
  readCoreStorage,
  saveCoreStorage,
  withCoreAdmin,
} from '@/services/singleNodeHotStorage';
import { teamIdOf } from '@/storage/core';
import { listTeamsWithRetentionJob } from '@/storage/hotStorage/allTeams';
import { advanceRoleVersion, getUser } from '@/storage/teams';
import { BaseError, StatusCode } from '@/utils/errors';
import logger from '@/utils/logger';

type Actor = { teamId: string; actorId: string };
const versionBody = z.strictObject({
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().min(1).max(500),
});
const decimal = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine(value => BigInt(value) <= (1n << 63n) - 1n);

export function publicCoreStorage(value: CoreStorage) {
  return {
    contract: value.contract,
    phase: value.phase,
    policy: value.policy,
    ...(value.job ? { job: value.job } : {}),
    history: value.history,
    audit: value.audit,
  };
}

// Role removals use this same Team fence. Audit, hold/policy, job and journal
// changes commit together; a transaction retry has no external storage effect.
async function privilegedCoreChange<T>(
  actor: Actor,
  work: (value: CoreStorage) => T,
) {
  await observeCorePhysical(await readCoreStorage(actor.teamId));
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      async () => {
        const teamId = teamIdOf(actor.teamId);
        const team = await advanceRoleVersion(teamId, session);
        const user = await getUser(teamId, actor.actorId, session);
        if (!team || !user || !can(effectiveRole(user), 'governance:manage'))
          throw new BaseError(
            'Forbidden',
            StatusCode.FORBIDDEN,
            true,
            'Storage administration permission required',
          );
        const previous = await readCoreStorage(actor.teamId, session),
          next = structuredClone(previous);
        const result = work(next);
        await assertCoreInventory(actor.teamId, session);
        await saveCoreStorage(previous, next, session);
        return result;
      },
      { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
    );
  } finally {
    await session.endSession();
  }
}

function record(
  value: CoreStorage,
  actorId: string,
  operation: string,
  reason: string,
) {
  if (auditReason(reason) !== reason || value.audit.length >= 4096)
    throw new BaseError(
      'Invalid change',
      StatusCode.BAD_REQUEST,
      true,
      'Use a non-sensitive reason; audit capacity must remain available',
    );
  value.audit.push({
    id: randomUUID(),
    actorId,
    operation,
    reason,
    at: new Date().toISOString(),
    policyVersion: value.policy.version,
  });
}
function archiveTerminal(value: CoreStorage) {
  if (!value.job) return;
  if (
    !['complete', 'cancelled'].includes(value.job.status) ||
    value.history.length >= 256
  )
    coreUnavailable();
  value.history.push(value.job);
  delete value.job;
}

export async function changeCorePolicy(
  actor: Actor,
  raw: unknown,
  operation: 'retention' | 'hold' | 'release',
  holdId?: string,
) {
  const body =
    operation === 'retention'
      ? versionBody.extend({ retentionSeconds }).parse(raw)
      : versionBody.parse(raw);
  await privilegedCoreChange(actor, value => {
    assertCorePolicyAvailable(value, body.expectedVersion);
    archiveTerminal(value);
    if (operation === 'retention')
      value.policy.retentionSeconds = retentionSeconds.parse(
        Reflect.get(body, 'retentionSeconds'),
      );
    else if (operation === 'hold')
      value.policy.holds.push({
        id: randomUUID(),
        actorId: actor.actorId,
        reason: body.reason,
        createdAt: new Date().toISOString(),
      });
    else {
      z.string().uuid().parse(holdId);
      if (!value.policy.holds.some(hold => hold.id === holdId))
        throw new BaseError(
          'Hold not found',
          StatusCode.NOT_FOUND,
          true,
          'Hold not found',
        );
      value.policy.holds = value.policy.holds.filter(
        hold => hold.id !== holdId,
      );
    }
    value.policy.version++;
    record(value, actor.actorId, `core.storage.${operation}`, body.reason);
  });
  return publicCoreStorage(await readCoreStorage(actor.teamId));
}

export async function startCoreRetention(actor: Actor, raw: unknown) {
  const body = versionBody.parse(raw);
  const baseline = await readCoreStorage(actor.teamId);
  assertCorePolicyAvailable(baseline, body.expectedVersion);
  const admittedClock = await storageClock(baseline);
  await privilegedCoreChange(actor, value => {
    assertCorePolicyAvailable(value, body.expectedVersion);
    if (value.policy.holds.length)
      throw new BaseError(
        'Storage held',
        StatusCode.CONFLICT,
        true,
        'A durable hold protects this storage',
      );
    // Reserve terminal audit/history capacity before creating an active fence.
    if (value.audit.length > 4093 || value.history.length >= 255)
      coreUnavailable();
    archiveTerminal(value);
    value.job = {
      id: randomUUID(),
      cutoffNanos: admittedClock.cutoffNanos,
      observedAtNanos: admittedClock.nowNanos,
      retentionSeconds: value.policy.retentionSeconds,
      policyVersion: value.policy.version,
      actorId: actor.actorId,
      status: 'active',
      cancelRequested: false,
      createdAt: new Date().toISOString(),
      steps: managedHotTables.map(table => ({
        table,
        tableUuid: value.tables.find(pin => pin.name === table)!.uuid,
        state: 'planned',
      })),
    };
    record(value, actor.actorId, 'core.retention.admit', body.reason);
  });
  return publicCoreStorage(await readCoreStorage(actor.teamId));
}

export async function cancelCoreRetention(
  actor: Actor,
  raw: unknown,
  jobId: string,
) {
  const body = versionBody.parse(raw);
  z.string().uuid().parse(jobId);
  await privilegedCoreChange(actor, value => {
    if (
      value.policy.version !== body.expectedVersion ||
      value.job?.id !== jobId ||
      !['active', 'blocked'].includes(value.job.status) ||
      value.audit.length > 4094
    )
      throw new BaseError(
        'Storage changed',
        StatusCode.CONFLICT,
        true,
        'Original retention job or policy changed',
      );
    if (!value.job.cancelRequested) {
      value.job.cancelRequested = true;
      record(
        value,
        actor.actorId,
        'core.retention.cancel-request',
        body.reason,
      );
    }
  });
  return publicCoreStorage(await readCoreStorage(actor.teamId));
}

async function storageClock(value: CoreStorage) {
  return withCoreAdmin(async client => {
    const rows = await (
      await client.query({
        query:
          'SELECT toString(toUnixTimestamp64Nano(now64(9))) AS nowNanos, toString(toUnixTimestamp64Nano(now64(9)-toIntervalSecond({seconds:UInt32}))) AS cutoffNanos, toString(toUnixTimestamp64Nano(now64(9)+INTERVAL 15 SECOND)) AS validUntilNanos',
        query_params: {
          seconds: retentionSeconds.parse(value.policy.retentionSeconds),
        },
        format: 'JSONEachRow',
      })
    ).json();
    return z
      .array(
        z.strictObject({
          nowNanos: decimal,
          cutoffNanos: decimal,
          validUntilNanos: decimal,
        }),
      )
      .length(1)
      .parse(rows)[0]!;
  });
}

export async function advanceCoreRetention(teamId: string) {
  let value = await readCoreStorage(teamId);
  const originalJob = value.job;
  if (
    value.phase !== 'ready' ||
    !originalJob ||
    !['active', 'blocked'].includes(originalJob.status)
  )
    return;
  if (value.policy.holds.length) return coreUnavailable();
  await observeCorePhysical(value);
  const index = originalJob.steps.findIndex(step => step.state === 'submitted');
  if (index >= 0) {
    // No recovery dispatch. Inspect and synchronously drain only this exact
    // original attempt/deadline; uncertainty keeps the document fenced.
    const step = originalJob.steps[index]!;
    const authority = {
      database: value.database,
      table: step.table,
      tableUuid: step.tableUuid,
      jobId: originalJob.id,
      attemptId: step.attemptId!,
      cutoffNanos: step.cutoffNanos!,
      validUntilNanos: step.validUntilNanos!,
    };
    const receipt = await withCoreAdmin(client =>
      inspectHotRetentionAttempt(client, authority),
    );
    if (receipt.state === 'unresolved') return;
    const next = structuredClone(value),
      target = next.job!.steps[index]!;
    target.state = receipt.state;
    target.receipt = receipt;
    // A drained attempt with remaining expired rows is an honest partial job,
    // not success or admission to automatically resend the same attempt.
    if (receipt.expiredRows !== '0' && !next.job!.cancelRequested)
      next.job!.status = 'blocked';
    await saveCoreStorage(value, next);
    return;
  }
  if (
    originalJob.cancelRequested ||
    originalJob.steps.every(
      step =>
        (step.state === 'complete' || step.state === 'drained') &&
        step.receipt?.expiredRows === '0',
    )
  ) {
    const next = structuredClone(value);
    if (originalJob.cancelRequested) {
      const clock = await storageClock(value);
      next.job!.cancellationDrainNanos = clock.nowNanos;
      const attempts = originalJob.steps.filter(
        step => step.attemptId !== undefined,
      );
      if (
        attempts.some(
          step => BigInt(clock.nowNanos) < BigInt(step.validUntilNanos!),
        )
      )
        return;
      for (const step of attempts) {
        const receipt = await withCoreAdmin(client =>
          inspectHotRetentionAttempt(client, {
            database: value.database,
            table: step.table,
            tableUuid: step.tableUuid,
            jobId: originalJob.id,
            attemptId: step.attemptId!,
            cutoffNanos: step.cutoffNanos!,
            validUntilNanos: step.validUntilNanos!,
          }),
        );
        if (receipt.state === 'unresolved') return;
        const target = next.job!.steps.find(
          entry => entry.table === step.table,
        )!;
        target.state = receipt.state;
        target.receipt = receipt;
      }
    }
    next.job!.status = originalJob.cancelRequested ? 'cancelled' : 'complete';
    record(
      next,
      originalJob.actorId,
      `core.retention.${next.job!.status}`,
      'Verified original physical attempt receipts',
    );
    const current = await readCoreStorage(teamId);
    if (
      current.revision !== value.revision ||
      current.job?.id !== originalJob.id
    )
      return;
    await observeCorePhysical(current);
    await saveCoreStorage(value, next);
    return;
  }
  if (originalJob.status === 'blocked') return;
  const planned = originalJob.steps.findIndex(step => step.state === 'planned');
  if (planned < 0) return coreUnavailable();
  const observedClock = await storageClock(value);
  const clock = {
    cutoffNanos: originalJob.cutoffNanos,
    validUntilNanos: observedClock.validUntilNanos,
  };
  // Reread after clock/physical inspection. Only the acknowledged CAS winner
  // may dispatch; holds/cancel/policy changes cannot be lost in that interval.
  const current = await readCoreStorage(teamId);
  if (
    current.revision !== value.revision ||
    current.job?.id !== originalJob.id ||
    current.job.cancelRequested
  )
    return;
  const next = structuredClone(current),
    step = next.job!.steps[planned]!;
  step.state = 'submitted';
  step.attemptId = randomUUID();
  Object.assign(step, clock);
  value = await saveCoreStorage(current, next);
  await withCoreAdmin(client =>
    submitPhysicalHotRetention(client, {
      database: value.database,
      table: step.table,
      tableUuid: step.tableUuid,
      jobId: originalJob.id,
      attemptId: step.attemptId!,
      ...clock,
    }),
  );
}

export function startCoreRetentionWorker() {
  if (!coreProfile()) return async () => undefined;
  let inFlight: Promise<void> | undefined;
  let stopped = false,
    running = false;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      for (const team of await listTeamsWithRetentionJob()) {
        if (stopped) break;
        try {
          await advanceCoreRetention(team);
        } catch {
          logger.warn(
            'Core retention remains fenced pending original storage verification',
          );
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    if (!running && !stopped)
      inFlight = tick().catch(() =>
        logger.warn('Core retention state unavailable'),
      );
  }, 1000);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await inFlight;
  };
}
