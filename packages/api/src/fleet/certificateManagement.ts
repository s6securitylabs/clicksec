import { randomUUID } from 'node:crypto';

import type { ClientSession } from 'mongoose';
import { z } from 'zod';

import { withRootRolloverFence } from '@/fleet/rootRollover';
import { beginAudit, completeAudit } from '@/governance/audit';
import { AgentModel } from '@/models/agent';
import {
  type AgentCertificateRevocation,
  AgentConnectionModel,
} from '@/models/agentConnection';
import {
  getCounter,
  setBusinessContext,
  withSpan,
} from '@/utils/instrumentation';

const inputSchema = z.strictObject({
  teamId: z.string().regex(/^[0-9a-f]{24}$/),
  instanceUid: z.string().regex(/^[0-9a-f]{32}$/),
  expectedGeneration: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - 1),
  reason: z.string().trim().min(1).max(500),
});
type Input = z.infer<typeof inputSchema>;
const operations = getCounter('hyperdx.opamp.client_certificate_operations', {
  description: 'Explicit owned certificate operations and bounded outcomes.',
});
async function owned(input: Input, session?: ClientSession) {
  const record = await AgentConnectionModel.findOne({
    team: input.teamId,
    instanceUid: input.instanceUid,
  })
    .session(session ?? null)
    .lean();
  if (
    !record ||
    !(await AgentModel.exists({
      _id: record.enrollmentId,
      team: input.teamId,
      instanceUid: input.instanceUid,
      role: record.role,
    }).session(session ?? null))
  )
    throw new Error('Owned agent certificate identity unavailable');
  return record;
}
const project = (record: Awaited<ReturnType<typeof owned>>) => ({
  teamId: record.team.toString(),
  instanceUid: record.instanceUid,
  generation: record.generation,
  state: record.revokedAt ? 'revoked' : record.active ? 'active' : 'pending',
  ...(record.active?.expiresAt
    ? { expiresAt: record.active.expiresAt.toISOString() }
    : {}),
  ...(record.revocation
    ? { correlationId: record.revocation.correlationId }
    : {}),
});
/** Private offline operator seam. No HTTP route admits credential or issuer inputs. */
export async function previewAgentCertificateRevocation(raw: Input) {
  const input = inputSchema.parse(raw);
  setBusinessContext({
    teamId: input.teamId,
    userId: 'system:opamp-certificate-operator',
  });
  const record = await owned(input);
  if (record.generation !== input.expectedGeneration)
    throw new Error('Agent certificate generation changed');
  operations.add(1, { operation: 'preview', outcome: 'allowed' });
  return project(record);
}

export async function revokeAgentCertificate(raw: Input) {
  const input = inputSchema.parse(raw);
  return withSpan('opamp.client_certificate.revoke', async () => {
    setBusinessContext({
      teamId: input.teamId,
      userId: 'system:opamp-certificate-operator',
    });
    const initial = await owned(input);
    const identity = {
      teamId: input.teamId,
      enrollmentId: initial.enrollmentId.toString(),
      instanceUid: input.instanceUid,
      role: initial.role,
    };
    const intent = await withRootRolloverFence(
      { operation: 'revoke', identity },
      async ({ session }) => {
        const record = await owned(input, session);
        if (record.revocation) {
          if (
            record.revocation.fromGeneration !== input.expectedGeneration ||
            record.revocation.reason !== input.reason
          )
            throw new Error(
              'Another certificate revocation intent requires reconciliation',
            );
          return record.revocation;
        }
        if (record.generation !== input.expectedGeneration || record.revokedAt)
          throw new Error('Agent certificate generation changed');
        const next: AgentCertificateRevocation = {
          correlationId: randomUUID(),
          reason: input.reason,
          fromGeneration: record.generation,
          toGeneration: record.generation + 1,
          auditCompleted: false,
        };
        const reserved = await AgentConnectionModel.updateOne(
          {
            team: input.teamId,
            instanceUid: input.instanceUid,
            enrollmentId: record.enrollmentId,
            generation: input.expectedGeneration,
            revocation: { $exists: false },
            revokedAt: { $exists: false },
          },
          { $set: { revocation: next } },
          { session },
        );
        if (reserved.modifiedCount !== 1)
          throw new Error('Agent revocation reservation changed');
        return next;
      },
    );
    await beginAudit({
      teamId: input.teamId,
      actorId: 'system:opamp-certificate-operator',
      role: 'system',
      permission: 'credentials:manage',
      operation: 'agent_certificate.revoke',
      reason: intent.reason,
      correlationId: intent.correlationId,
      version: `agent-certificate-revocation:${intent.toGeneration}`,
      resource: {
        type: 'agent_certificate',
        id: input.instanceUid,
        fromVersion: intent.fromGeneration,
        toVersion: intent.toGeneration,
      },
    });
    return withRootRolloverFence(
      { operation: 'revoke', identity },
      async ({ session }) => {
        let record = await owned(input, session);
        if (record.revocation?.correlationId !== intent.correlationId)
          throw new Error('Owned certificate revocation changed');
        if (!record.revokedAt) {
          const revoked = await AgentConnectionModel.updateOne(
            {
              team: input.teamId,
              instanceUid: input.instanceUid,
              enrollmentId: record.enrollmentId,
              generation: intent.fromGeneration,
              'revocation.correlationId': intent.correlationId,
              revokedAt: { $exists: false },
            },
            {
              $set: { revokedAt: new Date(), generation: intent.toGeneration },
            },
            { session },
          );
          if (revoked.modifiedCount !== 1)
            throw new Error('Owned certificate revocation changed');
          record = await owned(input, session);
        }
        if (!record.revokedAt || record.generation !== intent.toGeneration)
          throw new Error(
            'Agent certificate revocation remains unacknowledged',
          );
        await completeAudit(input.teamId, intent.correlationId, 200, session);
        const audited = await AgentConnectionModel.updateOne(
          {
            team: input.teamId,
            instanceUid: input.instanceUid,
            enrollmentId: record.enrollmentId,
            'revocation.correlationId': intent.correlationId,
          },
          { $set: { 'revocation.auditCompleted': true } },
          { session },
        );
        if (audited.matchedCount !== 1)
          throw new Error('Owned revocation audit changed');
        operations.add(1, { operation: 'revoke', outcome: 'stored' });
        return project(record);
      },
    );
  });
}
