import { z } from 'zod';

import { auditReason, beginAudit, completeAudit } from '@/governance/audit';
import {
  releaseLegalHold,
  updateStorageRetention,
} from '@/governance/policyManagement';
import {
  createLegalHold,
  ensureStoragePolicy,
} from '@/governance/storagePolicy';
import { assertTeamHoldProtection } from '@/governance/storageProtection';
import type { IStoragePolicy } from '@/models/storagePolicy';
import { BaseError, StatusCode } from '@/utils/errors';
import { setBusinessContext } from '@/utils/instrumentation';

const reason = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(value => auditReason(value) === value, 'Use a non-sensitive reason');
const version = z
  .number()
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER - 1);
export const retentionBody = z
  .object({
    expectedVersion: version,
    hotRetentionDays: z.number().int().min(1).max(3650),
    archiveRetentionDays: z.number().int().min(1).max(36500),
    reason,
  })
  .strict();
export const holdBody = z.object({ expectedVersion: version, reason }).strict();
export const holdParams = z.object({ holdId: z.string().uuid() }).strict();
type Actor = {
  teamId: string;
  actorId: string;
  role: string;
  parentCorrelationId?: string;
};
class ProtectionUnavailable extends BaseError {
  constructor() {
    super(
      'Protection unavailable',
      StatusCode.SERVICE_UNAVAILABLE,
      true,
      'Physical storage protection could not be observed; the hold was not created',
    );
    Object.setPrototypeOf(this, ProtectionUnavailable.prototype);
  }
}

export function publicStoragePolicy(policy: IStoragePolicy) {
  return {
    version: policy.version,
    hotRetentionDays: policy.hotRetentionDays,
    archiveRetentionDays: policy.archiveRetentionDays,
    holds: policy.holds.map(hold => ({
      id: hold.id,
      reason: hold.reason,
      createdBy: hold.createdBy,
      createdAt: hold.createdAt.toISOString(),
    })),
    ...(policy.mutation
      ? {
          mutation: {
            id: policy.mutation.id,
            action: policy.mutation.action,
            signal: policy.mutation.signal,
            actorId: policy.mutation.actorId,
            startedAt: policy.mutation.startedAt.toISOString(),
          },
        }
      : {}),
  };
}
export async function readTeamStoragePolicy(actor: Actor) {
  setBusinessContext({ teamId: actor.teamId, userId: actor.actorId });
  return publicStoragePolicy(await ensureStoragePolicy(actor.teamId));
}
async function perform<T>(
  actor: Actor,
  body: z.infer<typeof holdBody>,
  operation: string,
  work: () => Promise<T>,
  resource?: { type: string; id: string },
) {
  const id = await beginAudit({
    ...actor,
    permission: 'governance:manage',
    operation,
    reason: body.reason,
    resource: {
      type: resource?.type ?? 'storage_policy',
      id: resource?.id ?? actor.teamId,
      fromVersion: body.expectedVersion,
      toVersion: body.expectedVersion + 1,
    },
  });
  try {
    const result = await work();
    await completeAudit(actor.teamId, id, 200);
    return result;
  } catch (error) {
    // A failed post-effect audit write stays pending; don't invent a failed domain outcome.
    if (
      error instanceof BaseError &&
      (error.statusCode < 500 || error instanceof ProtectionUnavailable)
    )
      await completeAudit(actor.teamId, id, error.statusCode);
    throw error;
  }
}
export function setTeamRetention(
  actor: Actor,
  body: z.infer<typeof retentionBody>,
) {
  return perform(actor, body, 'storage.retention.update', async () =>
    publicStoragePolicy(
      await updateStorageRetention({
        teamId: actor.teamId,
        actorId: actor.actorId,
        expectedVersion: body.expectedVersion,
        hotRetentionDays: body.hotRetentionDays,
        archiveRetentionDays: body.archiveRetentionDays,
      }),
    ),
  );
}
export function releaseTeamHold(
  actor: Actor,
  holdId: string,
  body: z.infer<typeof holdBody>,
) {
  return perform(
    actor,
    body,
    'storage.hold.release',
    async () =>
      publicStoragePolicy(
        await releaseLegalHold({
          teamId: actor.teamId,
          actorId: actor.actorId,
          holdId,
          expectedVersion: body.expectedVersion,
        }),
      ),
    { type: 'storage_hold', id: holdId },
  );
}
export async function holdTeamStorage(
  actor: Actor,
  body: z.infer<typeof holdBody>,
) {
  return perform(actor, body, 'storage.hold.create', async () => {
    try {
      await assertTeamHoldProtection(actor.teamId, actor.actorId);
    } catch {
      throw new ProtectionUnavailable();
    }
    await createLegalHold({
      teamId: actor.teamId,
      actorId: actor.actorId,
      ...body,
    });
    return readTeamStoragePolicy(actor);
  });
}
