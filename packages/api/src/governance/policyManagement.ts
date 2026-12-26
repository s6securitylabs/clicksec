import { z } from 'zod';

import StoragePolicy from '@/models/storagePolicy';
import { BaseError, StatusCode } from '@/utils/errors';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const identity = z.object({
  teamId: z.string().regex(/^[a-f0-9]{24}$/i),
  actorId: z.string().min(1).max(80),
  expectedVersion: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER - 1),
});
export const retentionUpdateSchema = identity
  .extend({
    hotRetentionDays: z.number().int().min(1).max(3650),
    archiveRetentionDays: z.number().int().min(1).max(36500),
  })
  .strict();
const holdReleaseSchema = identity
  .extend({ holdId: z.string().uuid() })
  .strict();
const changes = getCounter('hyperdx.governance.policy_changes', {
  description: 'Guarded storage policy changes by operation and outcome.',
});

function conflict(): never {
  changes.add(1, { operation: 'policy', outcome: 'conflict' });
  const message = 'Storage policy is stale, busy, or the hold is unavailable';
  throw new BaseError(message, StatusCode.CONFLICT, true, message);
}

export async function updateStorageRetention(
  input: z.infer<typeof retentionUpdateSchema>,
) {
  const args = retentionUpdateSchema.parse(input);
  setBusinessContext({ teamId: args.teamId, userId: args.actorId });
  const policy = await StoragePolicy.findOneAndUpdate(
    {
      teamId: args.teamId,
      version: args.expectedVersion,
      mutation: { $exists: false },
    },
    {
      $set: {
        hotRetentionDays: args.hotRetentionDays,
        archiveRetentionDays: args.archiveRetentionDays,
      },
      $inc: { version: 1 },
    },
    { new: true },
  );
  if (!policy) conflict();
  changes.add(1, { operation: 'retention', outcome: 'updated' });
  return policy;
}

export async function releaseLegalHold(
  input: z.infer<typeof holdReleaseSchema>,
) {
  const args = holdReleaseSchema.parse(input);
  setBusinessContext({ teamId: args.teamId, userId: args.actorId });
  const policy = await StoragePolicy.findOneAndUpdate(
    {
      teamId: args.teamId,
      version: args.expectedVersion,
      mutation: { $exists: false },
      'holds.id': args.holdId,
    },
    { $pull: { holds: { id: args.holdId } }, $inc: { version: 1 } },
    { new: true },
  );
  if (!policy) conflict();
  changes.add(1, { operation: 'hold', outcome: 'released' });
  return policy;
}
