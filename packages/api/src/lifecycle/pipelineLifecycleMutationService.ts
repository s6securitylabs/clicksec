import {
  can,
  effectiveRole,
} from '@hyperdx/common-utils/dist/governancePermissions';
import type mongoose from 'mongoose';

import { AgentModel } from '@/models/agent';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import type { VersionHistoryActor } from '@/models/versionHistory';
import {
  requireNeverTurnedOn,
  wasNeverTurnedOn,
} from '@/pipelines/neverTurnedOn';
import {
  PipelineDrainRequiredError,
  pipelineRefusal,
} from '@/pipelines/queueLifecycleService';
import type { PipelineDefinition } from '@/pipelines/schema';
import { teamIdOf } from '@/storage/core';
import { getUser } from '@/storage/teams';

import {
  lifecycleCandidateDigest,
  selectPipelineLifecycleMutation,
} from './pipelineLifecycleMutationSelector';
import {
  createLifecycleOperation,
  serializeLifecycleOperation,
} from './pipelineLifecycleStore';

type MutationKind = 'mutation' | 'delete' | 'disable' | 'import' | 'rollback';

export class PipelineLifecycleSelectedError extends Error {
  readonly reason = 'pipeline-lifecycle-selected' as const;

  constructor(
    readonly operation: ReturnType<typeof serializeLifecycleOperation>,
  ) {
    super('A safe delivery change has started');
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class LifecycleOperatorRequiredError extends Error {
  readonly reason = 'lifecycle-operator-required' as const;
  readonly status = 403 as const;

  constructor() {
    super('Lifecycle operator authority is required');
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const labelsFrom = (value: unknown): Record<string, string> | undefined => {
  if (value instanceof Map) return Object.fromEntries(value);
  if (value != null && typeof value === 'object') {
    const entries = Object.entries(value);
    if (
      entries.every(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      )
    ) {
      return Object.fromEntries(entries);
    }
  }
  return undefined;
};

type GuardedMutationInput = {
  teamId: string;
  pipelineId: string;
  kind: MutationKind;
  before: PipelineDefinition;
  after: PipelineDefinition | null;
  intentScope?: string;
  actor: VersionHistoryActor;
  reason?: string;
  now?: Date;
};

export const selectGuardedPipelineMutation = async (
  input: GuardedMutationInput,
) => {
  const now = input.now ?? new Date();
  // Same authority as the lifecycle routes (middleware/auth.ts): the actor's
  // current team role must grant pipeline:write. The stored lifecycleOperator
  // flag is only a legacy role fallback inside effectiveRole.
  const actor = await getUser(
    teamIdOf(input.teamId),
    input.actor.userId.toString(),
  );
  if (actor == null || !can(effectiveRole(actor), 'pipeline:write'))
    throw new LifecycleOperatorRequiredError();
  if (input.kind === 'import') {
    const verified = await PipelineLifecycleOperationModel.findOne({
      team: input.teamId,
      pipeline: input.pipelineId,
      active: true,
      state: 'verifying',
      expectedPipelineVersion: input.before.version,
      'mutation.kind': 'import',
    });
    const candidateDigest = lifecycleCandidateDigest(
      input.kind,
      input.after,
      input.intentScope,
    );
    const denominator = verified?.denominator as
      | { candidate?: { digest?: string } }
      | undefined;
    if (
      verified != null &&
      verified.originalDeadline.getTime() > now.getTime() &&
      denominator?.candidate?.digest === candidateDigest
    ) {
      return { operationId: verified._id.toString() };
    }
  }
  const agents = await AgentModel.find({ team: input.teamId, role: 'gateway' });
  const selection = selectPipelineLifecycleMutation({
    teamId: input.teamId,
    pipelineId: input.pipelineId,
    kind: input.kind,
    before: input.before,
    after: input.after,
    intentScope: input.intentScope,
    now,
    agents: agents.map(agent => ({
      role: agent.role,
      lastSeen: agent.lastSeen,
      labels: labelsFrom(agent.labels),
      componentInventory: agent.componentInventory,
    })),
  });
  if (selection.status === 'unsupported') {
    throw new PipelineDrainRequiredError(pipelineRefusal(input.before));
  }
  const request = {
    kind: input.kind,
    expectedPipelineVersion: input.before.version,
    idempotencyKey: selection.operationId,
    reason: input.reason?.trim() || 'Safely change delivery settings',
    deadline: selection.deadline.toISOString(),
    target: {
      kind: 'pipeline-revision' as const,
      revision: input.before.version + 1,
      digest: selection.candidateDigest,
    },
  };
  const { operation } = await createLifecycleOperation({
    teamId: input.teamId,
    pipelineId: input.pipelineId,
    actor: input.actor,
    request,
    now,
    prepared: {
      operationId: selection.operationId,
      intentDigest: selection.intentDigest,
      denominator: selection.denominator,
      horizon: {
        retentionMs: selection.horizon.effectiveMs,
        safetyMarginMs: selection.horizon.safetyMarginMs,
        earliestRequiredAt: selection.horizon.earliestRequiredAt,
        remainingRecoverableHorizonMs:
          selection.horizon.effectiveMs - selection.horizon.safetyMarginMs,
      },
      mutation: { kind: input.kind, candidate: input.after },
    },
  });
  throw new PipelineLifecycleSelectedError(
    serializeLifecycleOperation(operation),
  );
};

/**
 * Decides a change that could affect events waiting in a queue. A pipeline that
 * was never turned on has no queue, so its change may go ahead with the
 * returned precondition, which the write must run. Any other pipeline needs the
 * safe-change workflow, which throws unless it has already finished.
 */
export const authorizeBacklogChange = async (
  input: GuardedMutationInput,
  session?: mongoose.ClientSession,
): Promise<{
  precondition?: (session: mongoose.ClientSession) => Promise<void>;
  operationId?: string;
}> => {
  const pipeline = {
    teamId: input.teamId,
    pipelineId: input.pipelineId,
    version: input.before.version,
  };
  return (await wasNeverTurnedOn(pipeline, session))
    ? { precondition: requireNeverTurnedOn(pipeline) }
    : selectGuardedPipelineMutation(input);
};
