import { z } from 'zod';

import { listAudits } from '@/storage/teams';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const cursorSchema = z
  .object({
    id: z.string().regex(/^[a-f0-9]{24}$/),
    createdAt: z.string().datetime(),
  })
  .strict();
export const auditQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(25),
    cursor: z.string().min(1).max(256).optional(),
    outcome: z.enum(['pending', 'allowed', 'denied', 'failed']).optional(),
  })
  .strict();
const reads = getCounter('hyperdx.governance.audit_reads', {
  description: 'Bounded audit page reads by outcome.',
});

export async function listTeamAudit(input: {
  teamId: string;
  actorId: string;
  query: z.infer<typeof auditQuerySchema>;
}) {
  setBusinessContext({ teamId: input.teamId, userId: input.actorId });
  const { cursor, limit, outcome } = input.query;
  let before: z.infer<typeof cursorSchema> | undefined;
  if (cursor) {
    try {
      const decoded = Buffer.from(cursor, 'base64url');
      if (decoded.toString('base64url') !== cursor)
        throw new Error('Invalid encoding');
      before = cursorSchema.parse(JSON.parse(decoded.toString('utf8')));
    } catch {
      throw new Error('Invalid audit cursor');
    }
  }
  const rows = await listAudits(input.teamId, {
    limit: limit + 1,
    outcome,
    before: before && {
      id: before.id,
      createdAt: new Date(before.createdAt),
    },
  });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  reads.add(1, { outcome: 'read' });
  return {
    data: page.map(row => ({
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      actorId: row.actorId,
      correlationId: row.correlationId,
      permission: row.permission,
      operation: row.operation,
      reason: row.reason,
      role: row.role,
      version: row.version,
      outcome: row.outcome,
      ...(row.resourceType
        ? { resourceType: row.resourceType, resourceId: row.resourceId }
        : {}),
      ...(row.fromVersion == null ? {} : { fromVersion: row.fromVersion }),
      ...(row.toVersion == null ? {} : { toVersion: row.toVersion }),
      ...(row.parentCorrelationId
        ? { parentCorrelationId: row.parentCorrelationId }
        : {}),
      ...(row.statusCode == null ? {} : { statusCode: row.statusCode }),
      ...(row.completedAt
        ? { completedAt: row.completedAt.toISOString() }
        : {}),
    })),
    ...(rows.length > limit && last
      ? {
          nextCursor: Buffer.from(
            JSON.stringify({
              id: last.id,
              createdAt: last.createdAt.toISOString(),
            }),
          ).toString('base64url'),
        }
      : {}),
  };
}
