import mongoose from 'mongoose';

import { ensureStoragePolicy } from '@/governance/storagePolicy';
import {
  assertOriginalArchiveReplayAvailable,
  fenceStorageReplayAdmission,
  recordStorageReplayAdmission,
} from '@/governance/storageReplayProtection';
import { buildLifecycleCommandIntent } from '@/lifecycle/pipelineLifecycleCommandOutbox';
import { digestLifecycleIntent } from '@/lifecycle/pipelineLifecycleIntent';
import {
  type PipelineLifecycleActor,
  type PipelineLifecycleRequest,
} from '@/lifecycle/pipelineLifecycleSchema';
import PipelineModel from '@/models/pipeline';
import {
  type IPipelineLifecycleOperation,
  PipelineLifecycleOperationModel,
} from '@/models/pipelineLifecycleOperation';
import type { PipelineDefinition } from '@/pipelines/schema';
import { isDuplicateKeyError } from '@/utils/errors';
import { setBusinessContext } from '@/utils/instrumentation';

export { serializeLifecycleOperation } from '@/lifecycle/pipelineLifecycleSerialization';

export class PipelineLifecycleStoreError extends Error {
  constructor(
    message: string,
    readonly reason:
      | 'pipeline-not-found'
      | 'pipeline-version-conflict'
      | 'lifecycle-intent-conflict'
      | 'lifecycle-operation-active'
      | 'lifecycle-operation-not-found'
      | 'lifecycle-cancel-conflict'
      | 'lifecycle-already-completed'
      | 'lifecycle-runtime-unavailable',
    readonly status: 404 | 409,
  ) {
    super(message);
  }
}

type CreateInput = {
  teamId: string;
  pipelineId: string;
  actor: PipelineLifecycleActor;
  request: PipelineLifecycleRequest;
  now?: Date;
  prepared?: {
    operationId: string;
    intentDigest: string;
    denominator: Record<string, unknown>;
    horizon: Record<string, unknown>;
    mutation: {
      kind: 'mutation' | 'delete' | 'disable' | 'import' | 'rollback';
      candidate: PipelineDefinition | null;
    };
  };
};

const existingForKey = async (input: CreateInput) =>
  PipelineLifecycleOperationModel.findOne({
    team: input.teamId,
    pipeline: input.pipelineId,
    idempotencyKey: input.request.idempotencyKey,
  })
    .read('primary')
    .readConcern('majority')
    .maxTimeMS(5000);

const translateExisting = async (input: CreateInput, digest: string) => {
  const existing = await existingForKey(input);
  if (existing == null) return undefined;
  if (existing.intentDigest !== digest) {
    throw new PipelineLifecycleStoreError(
      'Lifecycle operation conflicts with existing intent',
      'lifecycle-intent-conflict',
      409,
    );
  }
  return existing;
};

export const createLifecycleOperation = async (input: CreateInput) => {
  setBusinessContext({ teamId: input.teamId, userId: input.actor.userId });
  const digest =
    input.prepared?.intentDigest ?? digestLifecycleIntent(input.request);
  const before = await translateExisting(input, digest);
  if (before != null) return { operation: before, created: false };
  const replay =
    input.request.kind === 'restore' || input.request.kind === 'replay';
  if (replay) await ensureStoragePolicy(input.teamId);

  const session = await PipelineLifecycleOperationModel.db.startSession();
  let operation:
    | mongoose.HydratedDocument<IPipelineLifecycleOperation>
    | undefined;
  try {
    await session.withTransaction(
      async () => {
        const pipeline = await PipelineModel.findOne({
          _id: input.pipelineId,
          team: input.teamId,
          tombstonedAt: { $exists: false },
        }).session(session);
        if (pipeline == null) {
          throw new PipelineLifecycleStoreError(
            'Pipeline not found',
            'pipeline-not-found',
            404,
          );
        }
        if (pipeline.version !== input.request.expectedPipelineVersion) {
          throw new PipelineLifecycleStoreError(
            'Pipeline version changed',
            'pipeline-version-conflict',
            409,
          );
        }
        const at = input.now ?? new Date();
        if (replay) await fenceStorageReplayAdmission(input.teamId, session);
        if (
          input.request.kind === 'restore' &&
          input.request.horizon.source.kind === 'manifest'
        )
          await assertOriginalArchiveReplayAvailable(
            {
              teamId: input.teamId,
              pipelineId: input.pipelineId,
              manifestId: input.request.horizon.source.manifestId,
            },
            session,
          );
        const operationId = input.prepared?.operationId;
        const command =
          operationId == null
            ? undefined
            : buildLifecycleCommandIntent(operationId, {
                kind: 'quiesce',
                stateVersion: 2,
                adapter: 'gateway',
                target: 'gateway-set',
                parameterDigest: digest,
                expectedRemotePrecondition: `pipeline-version-${pipeline.version}`,
              });
        [operation] = await PipelineLifecycleOperationModel.create(
          [
            {
              ...(operationId == null ? {} : { _id: operationId }),
              team: input.teamId,
              pipeline: input.pipelineId,
              actor: input.actor,
              reason: input.request.reason,
              kind: input.request.kind,
              target: input.request.target,
              expectedPipelineVersion: input.request.expectedPipelineVersion,
              idempotencyKey: input.request.idempotencyKey,
              intentDigest: digest,
              state: input.prepared == null ? 'requested' : 'quiescing',
              stateVersion: input.prepared == null ? 1 : 2,
              active: true,
              originalDeadline: new Date(input.request.deadline),
              denominator: input.prepared?.denominator ?? {
                status: 'pending-discovery',
                priorRevision: pipeline.version,
                members: [],
                sinks: pipeline.destinations.map(item => item.destinationId),
                receipts: [],
              },
              horizon:
                input.prepared?.horizon ??
                ('horizon' in input.request
                  ? input.request.horizon
                  : {
                      retentionMs: 86_400_000,
                      safetyMarginMs: 3_600_000,
                      remainingRecoverableHorizonMs: 86_400_000,
                    }),
              caps: { maxAttempts: 8, maxCommands: 256, maxHistory: 256 },
              ...(input.prepared == null
                ? {}
                : {
                    mutation: { ...input.prepared.mutation, requestedAt: at },
                  }),
              commands: command == null ? [] : [command],
              history: [
                {
                  from: null,
                  to: 'requested',
                  stateVersion: 1,
                  at,
                  actor: input.actor,
                  reason: input.request.reason,
                },
                ...(input.prepared == null
                  ? []
                  : [
                      {
                        from: 'requested' as const,
                        to: 'quiescing' as const,
                        stateVersion: 2,
                        at,
                        actor: input.actor,
                        reason: 'Frozen exact gateway delivery membership',
                        commandId: command?.commandId,
                      },
                    ]),
              ],
            },
          ],
          { session },
        );
      },
      { writeConcern: { w: 'majority' } },
    );
  } catch (error) {
    if (error instanceof PipelineLifecycleStoreError) throw error;
    if (isDuplicateKeyError(error)) {
      const raced = await translateExisting(input, digest);
      if (raced != null) return { operation: raced, created: false };
      throw new PipelineLifecycleStoreError(
        'Another lifecycle operation is active',
        'lifecycle-operation-active',
        409,
      );
    }
    throw error;
  } finally {
    await session.endSession();
  }
  if (operation == null)
    throw new Error('Lifecycle transaction did not commit');
  if (replay) recordStorageReplayAdmission(input.teamId);
  return { operation, created: true };
};

export const getLifecycleOperation = (input: {
  teamId: string;
  pipelineId: string;
  operationId: string;
}) =>
  mongoose.Types.ObjectId.isValid(input.operationId)
    ? PipelineLifecycleOperationModel.findOne({
        _id: input.operationId,
        team: input.teamId,
        pipeline: input.pipelineId,
      })
    : null;
