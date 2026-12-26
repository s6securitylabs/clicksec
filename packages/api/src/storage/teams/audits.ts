import type { FilterQuery } from 'mongoose';

import PrivilegedAudit, {
  type IPrivilegedAudit,
} from '@/models/privilegedAudit';
import type { Db } from '@/storage/core';

import type { AuditIntent, AuditRecord } from './types';

// The team of an audit record is stored as text, exactly as the caller gave
// it, and not as an id. Local mode has a team whose text is not an id. So these
// functions take text, where the rest of this folder takes a TeamId.

export type AuditPage = {
  limit: number;
  outcome?: AuditRecord['outcome'];
  /** Only records that come after this one in the list. */
  before?: { id: string; createdAt: Date };
};

/** Newest first. */
export async function listAudits(
  team: string,
  { limit, outcome, before }: AuditPage,
): Promise<(AuditRecord & { id: string })[]> {
  const rows = await PrivilegedAudit.find({
    teamId: team,
    ...(outcome ? { outcome } : {}),
    ...(before
      ? {
          $or: [
            { createdAt: { $lt: before.createdAt } },
            { createdAt: before.createdAt, _id: { $lt: before.id } },
          ],
        }
      : {}),
  })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .lean();
  return rows.map(({ _id, ...row }) => ({ ...row, id: _id.toString() }));
}

/** Throws the database's duplicate error if the correlation id is in use. */
export async function addPendingAudit(
  team: string,
  intent: Omit<AuditIntent, 'teamId'>,
): Promise<void> {
  await PrivilegedAudit.create({ ...intent, teamId: team, outcome: 'pending' });
}

/** False when the team has no such record that is still pending. */
export async function finishAudit(
  team: string,
  correlationId: string,
  result: Required<Pick<AuditRecord, 'outcome' | 'statusCode' | 'completedAt'>>,
  db?: Db,
): Promise<boolean> {
  const updated = await PrivilegedAudit.updateOne(
    { teamId: team, correlationId, outcome: 'pending' },
    { $set: result },
    { session: db },
  );
  return updated.modifiedCount === 1;
}

type AuditMatch = Partial<Omit<AuditRecord, 'teamId'>> & {
  correlationId: string;
};

export async function auditExists(
  team: string,
  match: AuditMatch,
  db?: Db,
): Promise<boolean> {
  return (
    (await PrivilegedAudit.exists({ ...match, teamId: team }).session(
      db ?? null,
    )) != null
  );
}

/**
 * Whether a finished record is stored safely, on most of the database's
 * members. Waits for up to five seconds.
 */
export async function finishedAuditExists(
  team: string,
  match: AuditMatch,
): Promise<boolean> {
  const filter: FilterQuery<IPrivilegedAudit> = {
    ...match,
    teamId: team,
    completedAt: { $type: 'date' },
  };
  return (
    (await PrivilegedAudit.exists(filter)
      .read('primary')
      .readConcern('majority')
      .maxTimeMS(5000)) != null
  );
}
