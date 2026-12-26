import { randomUUID } from 'crypto';
import { z } from 'zod';

import { CODE_VERSION } from '@/config';
import { isMongoDuplicateKey } from '@/opamp/services/mongoDuplicateKey';
import type { Db } from '@/storage/core';
import { addPendingAudit, auditExists, finishAudit } from '@/storage/teams';
import { findAudit } from '@/storage/teams/allTeams';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';
import logger from '@/utils/logger';

const auditWrites = getCounter('hyperdx.governance.audit_writes', {
  description: 'Durable privileged audit writes by bounded stage and outcome.',
});

/** Recognized credential forms only; this cannot identify arbitrary secret text. */
const authCredentialReason =
  /(?:^|[^a-z0-9_])(?:bearer|basic)(?:[_-][a-z0-9_-]+)?(?:\s+|\s*[:=]\s*|["'<[]\s*)\S/i;
// Control/format characters can separate a recognizable credential scheme.
const credentialReasonSeparator = /[\p{Cc}\p{Cf}]/gu;

/** Exclude credentials/URLs from caller reasons; never accept a raw request body. */
export function auditReason(reason?: string): string {
  if (!reason) return 'Authenticated product operation';
  if (
    reason.length > 500 ||
    Array.from(reason).some(character => character.charCodeAt(0) < 32) ||
    /https?:\/\/|(?:password|token|secret|authorization)\s*[:=]/i.test(
      reason,
    ) ||
    authCredentialReason.test(reason.replace(credentialReasonSeparator, ' '))
  ) {
    return 'Caller reason omitted: contains sensitive or invalid text';
  }
  return reason.trim() || 'Authenticated product operation';
}

export async function beginAudit(input: {
  teamId: string;
  actorId: string;
  permission: string;
  operation: string;
  role: string;
  reason?: string;
  version?: string;
  resource?: {
    type: string;
    id: string;
    fromVersion?: number;
    toVersion?: number;
  };
  parentCorrelationId?: string;
  /** Trusted recovery intent ID, persisted privately before the first attempt. */
  correlationId?: string;
}) {
  setBusinessContext({ teamId: input.teamId, userId: input.actorId });
  const correlationId = input.correlationId
    ? z.string().uuid().parse(input.correlationId)
    : randomUUID();
  const intent = {
    actorId: input.actorId,
    correlationId,
    permission: input.permission,
    operation: input.operation,
    role: input.role,
    reason: auditReason(input.reason),
    version: input.version?.trim() || CODE_VERSION?.trim() || 'unversioned',
    ...(input.resource
      ? {
          resourceType: input.resource.type,
          resourceId: input.resource.id,
          fromVersion: input.resource.fromVersion,
          toVersion: input.resource.toVersion,
        }
      : {}),
    ...(input.parentCorrelationId
      ? { parentCorrelationId: input.parentCorrelationId }
      : {}),
  };
  try {
    await addPendingAudit(input.teamId, intent);
    auditWrites.add(1, { stage: 'intent', outcome: 'stored' });
    return correlationId;
  } catch (error) {
    if (input.correlationId && isMongoDuplicateKey(error)) {
      const existing = await findAudit(correlationId);
      if (
        existing &&
        (existing.outcome === 'pending' || existing.outcome === 'allowed') &&
        existing.teamId === input.teamId &&
        existing.actorId === intent.actorId &&
        existing.permission === intent.permission &&
        existing.operation === intent.operation &&
        existing.role === intent.role &&
        existing.reason === intent.reason &&
        existing.version === intent.version &&
        existing.resourceType === intent.resourceType &&
        existing.resourceId === intent.resourceId &&
        existing.fromVersion === intent.fromVersion &&
        existing.toVersion === intent.toVersion &&
        existing.parentCorrelationId === intent.parentCorrelationId
      ) {
        auditWrites.add(1, { stage: 'intent', outcome: 'reused' });
        return correlationId;
      }
      auditWrites.add(1, { stage: 'intent', outcome: 'refused' });
      throw new Error(
        'Audit recovery intent does not match a reusable receipt',
      );
    }
    auditWrites.add(1, { stage: 'intent', outcome: 'error' });
    throw error;
  }
}

export async function completeAudit(
  teamId: string,
  correlationId: string,
  statusCode: number,
  db?: Db,
) {
  const outcome =
    statusCode < 400 ? 'allowed' : statusCode === 403 ? 'denied' : 'failed';
  try {
    const finished = await finishAudit(
      teamId,
      correlationId,
      { outcome, statusCode, completedAt: new Date() },
      db,
    );
    if (!finished) {
      if (
        await auditExists(teamId, { correlationId, outcome, statusCode }, db)
      ) {
        auditWrites.add(1, { stage: 'outcome', outcome: 'reused' });
        return;
      }
      throw new Error('Audit outcome lost its intent');
    }
    auditWrites.add(1, { stage: 'outcome', outcome: 'stored' });
  } catch (error) {
    auditWrites.add(1, { stage: 'outcome', outcome: 'error' });
    // The durable intent remains pending/unknown; never invent a success.
    logger.error(
      { teamId, correlationId },
      'Privileged audit outcome requires reconciliation',
    );
    throw error;
  }
}
