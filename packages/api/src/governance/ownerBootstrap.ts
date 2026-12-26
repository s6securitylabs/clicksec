import { z } from 'zod';

import { beginAudit, completeAudit } from '@/governance/audit';
import { type Db, toTeamId, transaction } from '@/storage/core';
import * as teams from '@/storage/teams';
import { BaseError, StatusCode } from '@/utils/errors';
import {
  getCounter,
  setBusinessContext,
  withSpan,
} from '@/utils/instrumentation';
import { objectIdSchema } from '@/utils/zod';

const inputSchema = z
  .object({
    teamId: objectIdSchema,
    userId: objectIdSchema,
    expectedVersion: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER - 1),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
const attempts = getCounter('hyperdx.governance.owner_bootstrap', {
  description:
    'Explicit offline owner bootstrap by bounded operation and outcome.',
});
type Input = z.infer<typeof inputSchema>;
const refuse = (message: string, statusCode = StatusCode.CONFLICT) =>
  new BaseError(message, statusCode, true, message);

async function inspect(input: Input, db?: Db) {
  const teamId = toTeamId(input.teamId);
  const team = await teams.getTeam(teamId, db);
  if (!team) throw refuse('Team not found', StatusCode.NOT_FOUND);
  if ((team.governanceRoleVersion ?? 0) !== input.expectedVersion)
    throw refuse(
      'Team version changed; review the current team before applying',
    );
  const member = await teams.getUser(teamId, input.userId, db);
  if (!member) throw refuse('Team member not found', StatusCode.NOT_FOUND);
  const ownerCount = await teams.countOwners(teamId, {}, db);
  if (ownerCount !== 0) throw refuse('Team already has an owner');
  return {
    teamId: input.teamId,
    userId: input.userId,
    expectedVersion: input.expectedVersion,
    ownerCount,
    role: member.role ?? null,
    nextRole: 'owner',
  };
}

/** Offline operator entry point; it is deliberately never exposed as an HTTP route. */
export async function previewOwnerBootstrap(raw: Input) {
  const input = inputSchema.parse(raw);
  setBusinessContext({
    teamId: input.teamId,
    userId: 'system:owner-bootstrap',
  });
  try {
    const result = await inspect(input);
    attempts.add(1, { operation: 'preview', outcome: 'allowed' });
    return result;
  } catch (error) {
    attempts.add(1, { operation: 'preview', outcome: 'refused' });
    throw error;
  }
}

export async function applyOwnerBootstrap(raw: Input) {
  const input = inputSchema.parse(raw);
  return withSpan('governance.owner_bootstrap', async span => {
    setBusinessContext({
      teamId: input.teamId,
      userId: 'system:owner-bootstrap',
    });
    span.setAttribute(
      'hyperdx.governance.expected_version',
      input.expectedVersion,
    );
    const correlationId = await beginAudit({
      teamId: input.teamId,
      actorId: 'system:owner-bootstrap',
      role: 'system',
      permission: 'governance:manage',
      operation: 'team.owner.bootstrap',
      reason: input.reason,
      resource: {
        type: 'team_owner',
        id: input.userId,
        fromVersion: input.expectedVersion,
        toVersion: input.expectedVersion + 1,
      },
    });
    const teamId = toTeamId(input.teamId);
    try {
      await transaction(async db => {
        const team = await teams.advanceRoleVersion(
          teamId,
          db,
          input.expectedVersion,
        );
        if (!team)
          throw refuse(
            'Team version changed; review the current team before applying',
          );
        // The same team record serializes all regular role changes and competing bootstraps.
        await inspect(
          { ...input, expectedVersion: input.expectedVersion + 1 },
          db,
        );
        if (!(await teams.setUserRole(teamId, input.userId, 'owner', db)))
          throw refuse('Team member changed');
        await completeAudit(input.teamId, correlationId, StatusCode.OK, db);
      });
      attempts.add(1, { operation: 'apply', outcome: 'stored' });
      return {
        teamId: input.teamId,
        userId: input.userId,
        role: 'owner',
        version: input.expectedVersion + 1,
        correlationId,
      };
    } catch (error) {
      // Unknown transaction commit outcomes retain a pending receipt for reconciliation.
      if (
        error instanceof BaseError &&
        [StatusCode.NOT_FOUND, StatusCode.CONFLICT].includes(error.statusCode)
      )
        await completeAudit(input.teamId, correlationId, error.statusCode);
      attempts.add(1, { operation: 'apply', outcome: 'refused' });
      throw error;
    }
  });
}
