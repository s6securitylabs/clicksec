import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { z } from 'zod';

import { assertNoLeftoverNativeArchive } from '@/governance/leftoverNativeArchive';
import { assertNoActiveStorageReplay } from '@/governance/storageReplayProtection';
import StoragePolicy from '@/models/storagePolicy';
import { BaseError, isDuplicateKeyError, StatusCode } from '@/utils/errors';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const teamIdentity = z.string().regex(/^[a-f0-9]{24}$/i);
const actorIdentity = z.string().min(1).max(80);
const actionSchema = z.object({
  teamId: teamIdentity,
  pipelineId: z.string().min(1).max(80).optional(),
  signal: z.enum(['logs', 'traces', 'metrics']),
  action: z.enum(['archive_publish', 'restore', 'delete', 'compact', 'expire']),
  actorId: actorIdentity.optional(),
});
export type StorageAction = z.infer<typeof actionSchema>;
const destructive = new Set<StorageAction['action']>([
  'delete',
  'compact',
  'expire',
]);
const admissions = getCounter('hyperdx.governance.storage_admissions', {
  description: 'Storage policy admission decisions by action and outcome.',
});

function receipt(policy: {
  version: number;
  holds: { id: string }[];
  hotRetentionDays: number;
  archiveRetentionDays: number;
}) {
  return {
    policyVersion: policy.version,
    holdIds: policy.holds.map(hold => hold.id),
    hotRetentionDays: policy.hotRetentionDays,
    archiveRetentionDays: policy.archiveRetentionDays,
  };
}

export async function ensureStoragePolicy(teamId: string) {
  teamIdentity.parse(teamId);
  try {
    const policy = await StoragePolicy.findOneAndUpdate(
      { teamId },
      {
        $setOnInsert: {
          teamId,
          version: 1,
          hotRetentionDays: 30,
          archiveRetentionDays: 365,
          holds: [],
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    if (policy == null)
      throw new Error('Storage policy could not be initialized');
    return policy;
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    return StoragePolicy.findOne({ teamId }).orFail();
  }
}

// This read admits additive copies. A destructive executor must also acquire
// beginStorageMutation's atomic fence; a read alone cannot authorize deletion.
export async function assertStorageAction(input: StorageAction) {
  const action = actionSchema.parse(input);
  setBusinessContext({ teamId: action.teamId, userId: action.actorId });
  try {
    const policy =
      (await StoragePolicy.findOne({ teamId: action.teamId })) ??
      (await ensureStoragePolicy(action.teamId));
    if (destructive.has(action.action) && policy.holds.length > 0) {
      admissions.add(1, { action: action.action, outcome: 'held' });
      throw new Error('A legal hold protects the original evidence');
    }
    if (
      (destructive.has(action.action) || action.action === 'restore') &&
      policy.mutation != null
    ) {
      admissions.add(1, { action: action.action, outcome: 'busy' });
      throw new Error('A storage operation requires reconciliation');
    }
    admissions.add(1, { action: action.action, outcome: 'admitted' });
    return receipt(policy);
  } catch (error) {
    admissions.add(1, { action: action.action, outcome: 'error' });
    throw error;
  }
}

export async function createLegalHold(input: {
  teamId: string;
  actorId: string;
  reason: string;
  expectedVersion?: number;
}) {
  const { teamId, actorId, reason, expectedVersion } = z
    .object({
      teamId: teamIdentity,
      actorId: actorIdentity,
      reason: z.string().trim().min(1).max(500),
      expectedVersion: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER - 1)
        .optional(),
    })
    .strict()
    .parse(input);
  setBusinessContext({ teamId, userId: actorId });
  const hold = {
    id: randomUUID(),
    reason,
    createdBy: actorId,
    createdAt: new Date(),
  };
  const session = await mongoose.startSession();
  let result: ({ hold: typeof hold } & ReturnType<typeof receipt>) | undefined;
  try {
    await session.withTransaction(
      async () => {
        const policy = await StoragePolicy.findOneAndUpdate(
          {
            teamId,
            ...(expectedVersion == null ? {} : { version: expectedVersion }),
            mutation: { $exists: false },
            'holds.199': { $exists: false },
          },
          { $push: { holds: hold }, $inc: { version: 1 } },
          { new: true, session },
        );
        if (policy == null) {
          const message =
            'Storage policy is stale, missing, at its hold limit, or a storage operation is in flight';
          throw new BaseError(message, StatusCode.CONFLICT, true, message);
        }
        // A hold cannot protect data left by the old native archive.
        try {
          await assertNoLeftoverNativeArchive(teamId, session);
        } catch {
          throw new BaseError(
            'Native catalog snapshot retention protection is unavailable',
            StatusCode.SERVICE_UNAVAILABLE,
            true,
            'Native archive protection could not be observed; the legal hold was not created',
          );
        }
        result = { hold, ...receipt(policy) };
      },
      { writeConcern: { w: 'majority' } },
    );
    if (!result) throw new Error('Legal hold transaction did not commit');
    admissions.add(1, { action: 'hold', outcome: 'created' });
    return result;
  } catch (error) {
    admissions.add(1, { action: 'hold', outcome: 'refused' });
    throw error;
  } finally {
    await session.endSession();
  }
}

export async function beginStorageMutation(
  input: StorageAction & { actorId: string },
) {
  const action = actionSchema
    .extend({
      action: z.enum(['delete', 'compact', 'expire']),
      actorId: actorIdentity,
    })
    .parse(input);
  setBusinessContext({ teamId: action.teamId, userId: action.actorId });
  const mutation = {
    id: randomUUID(),
    action: action.action,
    signal: action.signal,
    actorId: action.actorId,
    startedAt: new Date(),
  };
  const session = await mongoose.startSession();
  let result:
    | ({ mutation: typeof mutation } & ReturnType<typeof receipt>)
    | undefined;
  try {
    await session.withTransaction(
      async () => {
        const policy = await StoragePolicy.findOneAndUpdate(
          {
            teamId: action.teamId,
            'holds.0': { $exists: false },
            mutation: { $exists: false },
          },
          { $set: { mutation }, $inc: { version: 1 } },
          { new: true, session },
        );
        if (!policy)
          throw new Error(
            'Storage is held or busy; destructive admission refused',
          );
        await assertNoActiveStorageReplay(action.teamId, session);
        result = { mutation, ...receipt(policy) };
      },
      { writeConcern: { w: 'majority' } },
    );
    if (!result) throw new Error('Storage mutation transaction did not commit');
    admissions.add(1, { action: action.action, outcome: 'fenced' });
    return result;
  } catch (error) {
    admissions.add(1, { action: action.action, outcome: 'refused' });
    throw error;
  } finally {
    await session.endSession();
  }
}

export async function finishStorageMutation(
  teamId: string,
  mutationId: string,
) {
  teamIdentity.parse(teamId);
  z.string().uuid().parse(mutationId);
  const result = await StoragePolicy.findOneAndUpdate(
    { teamId, 'mutation.id': mutationId },
    { $unset: { mutation: 1 }, $inc: { version: 1 } },
    { new: true },
  );
  if (result == null)
    throw new Error('Storage receipt does not own the mutation fence');
  return receipt(result);
}
