import { randomUUID } from 'node:crypto';

import type { ClientSession } from 'mongoose';
import { z } from 'zod';

import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import Lifecycle from '@/models/pipelineLifecycleOperation';
import StoragePolicy from '@/models/storagePolicy';
import { BaseError, StatusCode } from '@/utils/errors';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const identity = z.string().regex(/^[a-f0-9]{24}$/);
const decisions = getCounter('hyperdx.governance.storage_replay_admissions', {
  description: 'Storage replay and destructive exclusion decisions.',
});
function conflict(): never {
  throw new BaseError(
    'Storage operation conflict',
    StatusCode.CONFLICT,
    true,
    'A storage replay or destructive operation requires reconciliation',
  );
}
function transaction(teamId: string, session: ClientSession) {
  identity.parse(teamId);
  setBusinessContext({ teamId });
  if (!session.inTransaction())
    throw new Error('Storage replay protection requires a policy transaction');
}

/** The policy write serializes replay creation with every destructive admission.
 * Holds permit additive restore. Private nonces grant no deletion authority.
 */
export async function fenceStorageReplayAdmission(
  teamId: string,
  session: ClientSession,
) {
  transaction(teamId, session);
  const result = await StoragePolicy.updateOne(
    { teamId, mutation: { $exists: false } },
    { $set: { replayAdmissionNonce: randomUUID() } },
    { session },
  );
  if (result.matchedCount !== 1) {
    decisions.add(1, { action: 'replay', outcome: 'refused' });
    conflict();
  }
  decisions.add(1, { action: 'replay', outcome: 'fenced' });
}

/** Count admission only after the complete lifecycle transaction commits. */
export function recordStorageReplayAdmission(teamId: string) {
  identity.parse(teamId);
  setBusinessContext({ teamId });
  decisions.add(1, { action: 'replay', outcome: 'admitted' });
}

/** A completed destructive receipt remains protective after the policy fence
 * is released. Unknown or interrupted receipts likewise grant no restore.
 * Read only after the same transaction writes the shared policy nonce.
 */
export async function assertOriginalArchiveReplayAvailable(
  owner: { teamId: string; pipelineId: string; manifestId: string },
  session: ClientSession,
) {
  transaction(owner.teamId, session);
  identity.parse(owner.pipelineId);
  z.string().uuid().parse(owner.manifestId);
  if (await ArchiveExpiryJob.exists(owner).session(session).maxTimeMS(5000)) {
    decisions.add(1, { action: 'replay', outcome: 'refused' });
    throw new BaseError(
      'Original archive restore conflict',
      StatusCode.CONFLICT,
      true,
      'The original archive has an expiry receipt or requires reconciliation',
    );
  }
}

/** Call after writing the shared policy inside the destructive transaction.
 * Unresolved active operations remain protective after deadline/lease expiry.
 */
export async function assertNoActiveStorageReplay(
  teamId: string,
  session: ClientSession,
) {
  transaction(teamId, session);
  if (
    await Lifecycle.exists({
      team: teamId,
      active: true,
      kind: { $in: ['restore', 'replay'] },
    })
      .session(session)
      .maxTimeMS(5000)
  ) {
    decisions.add(1, { action: 'destructive', outcome: 'refused' });
    conflict();
  }
  decisions.add(1, { action: 'destructive', outcome: 'admitted' });
}
