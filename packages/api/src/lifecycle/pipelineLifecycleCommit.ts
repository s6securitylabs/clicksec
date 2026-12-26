import mongoose from 'mongoose';

import {
  allLifecycleMembersRecorded,
  LifecycleProgressDenominatorSchema,
  stopUnsafeLifecycleAdvance,
} from '@/lifecycle/pipelineLifecycleProgress';
import { PipelineModel } from '@/models/pipeline';
import type { PipelineLifecycleCommand } from '@/models/pipelineLifecycleOperation';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import {
  applyVersionedMutationInSession,
  type PipelineHistorySnapshot,
} from '@/models/versionHistory';
import { type PipelineDefinition, PipelineSchema } from '@/pipelines/schema';

const plainCommand = (
  command: PipelineLifecycleCommand,
): PipelineLifecycleCommand => ({
  commandId: command.commandId,
  kind: command.kind,
  stateVersion: command.stateVersion,
  adapter: command.adapter,
  target: command.target,
  parameterDigest: command.parameterDigest,
  expectedRemotePrecondition: command.expectedRemotePrecondition,
  status: command.status,
  ...(command.remoteIdentity == null
    ? {}
    : { remoteIdentity: command.remoteIdentity }),
  ...(command.cleanupIdentity == null
    ? {}
    : { cleanupIdentity: command.cleanupIdentity }),
});

const snapshotFromCandidate = (
  candidate: PipelineDefinition,
): PipelineHistorySnapshot => {
  const parsed = PipelineSchema.parse(candidate);
  const { version: _version, ...snapshot } = parsed;
  return snapshot;
};

export const finishAppliedOperation = async (
  operationId: mongoose.Types.ObjectId,
) => {
  const session = await PipelineLifecycleOperationModel.db.startSession();
  try {
    await session.withTransaction(
      async () => {
        const operation = await PipelineLifecycleOperationModel.findOne({
          _id: operationId,
          active: true,
          state: 'applying',
        }).session(session);
        if (operation == null) return;
        if (
          await stopUnsafeLifecycleAdvance(operation, {
            session,
            candidateCommit: true,
          })
        )
          return;
        const denominator = LifecycleProgressDenominatorSchema.parse(
          operation.denominator,
        );
        if (
          !allLifecycleMembersRecorded(
            denominator.members,
            denominator.applyReceipts,
            denominator.lostMembers,
          ) ||
          !allLifecycleMembersRecorded(
            denominator.members,
            denominator.deliveryReceipts,
            denominator.lostMembers,
          )
        ) {
          return;
        }
        const mutation = operation.mutation;
        if (mutation?.kind === 'import') {
          const at = new Date();
          const applyCommand = operation.commands
            .slice()
            .reverse()
            .find(command => command.kind === 'apply');
          const remoteIdentity = denominator.applyReceipts
            .map(record => `${record.gatewayId}:${record.configHash}`)
            .sort()
            .join(',');
          const commands = operation.commands.map(command =>
            command.commandId === applyCommand?.commandId
              ? {
                  ...plainCommand(command),
                  status: 'receipted' as const,
                  remoteIdentity,
                }
              : plainCommand(command),
          );
          await PipelineLifecycleOperationModel.updateOne(
            {
              _id: operation._id,
              active: true,
              state: 'applying',
              stateVersion: operation.stateVersion,
            },
            {
              $set: { state: 'verifying', stateVersion: 5, commands },
              $push: {
                history: {
                  from: 'applying',
                  to: 'verifying',
                  stateVersion: 5,
                  at,
                  actor: operation.actor,
                  reason:
                    'Every selected gateway applied the exact signed import candidate',
                  commandId: applyCommand?.commandId,
                },
              },
            },
            { session, runValidators: true },
          );
          return;
        }
        const candidateSnapshot =
          mutation?.kind === 'delete'
            ? ({ tombstone: true } as const)
            : mutation?.candidate == null
              ? undefined
              : snapshotFromCandidate(mutation.candidate);
        if (mutation == null || candidateSnapshot == null) {
          await PipelineLifecycleOperationModel.updateOne(
            { _id: operation._id, stateVersion: operation.stateVersion },
            {
              $set: {
                state: 'reconciliation_required',
                stateVersion: operation.stateVersion + 1,
              },
            },
            { session, runValidators: true },
          );
          return;
        }

        const at = new Date();
        await applyVersionedMutationInSession(
          {
            model: PipelineModel,
            filter: { _id: operation.pipeline, team: operation.team },
            expectedVersion: operation.expectedPipelineVersion,
            actor: {
              userId: operation.actor.userId.toString(),
              email: operation.actor.email,
            },
            at,
            reason: operation.reason,
            mutate: () => candidateSnapshot,
          },
          session,
        );

        const applyCommand = operation.commands
          .slice()
          .reverse()
          .find(command => command.kind === 'apply');
        const remoteIdentity = denominator.applyReceipts
          .map(record => `${record.gatewayId}:${record.configHash}`)
          .sort()
          .join(',');
        const commands = operation.commands.map(command =>
          command.commandId === applyCommand?.commandId
            ? {
                ...plainCommand(command),
                status: 'receipted' as const,
                remoteIdentity,
              }
            : plainCommand(command),
        );
        const result = await PipelineLifecycleOperationModel.updateOne(
          {
            _id: operation._id,
            active: true,
            state: 'applying',
            stateVersion: operation.stateVersion,
          },
          {
            $set: {
              state: 'completed',
              stateVersion: 7,
              active: false,
              commands,
            },
            $push: {
              history: {
                $each: [
                  {
                    from: 'applying',
                    to: 'verifying',
                    stateVersion: 5,
                    at,
                    actor: operation.actor,
                    reason:
                      'Every selected gateway applied its offered candidate',
                    commandId: applyCommand?.commandId,
                  },
                  {
                    from: 'verifying',
                    to: 'replaying',
                    stateVersion: 6,
                    at,
                    actor: operation.actor,
                    reason:
                      'The candidate pointer and history committed atomically',
                  },
                  {
                    from: 'replaying',
                    to: 'completed',
                    stateVersion: 7,
                    at,
                    actor: operation.actor,
                    reason:
                      'Held delivery was released by the applied gateway configuration',
                  },
                ],
              },
            },
          },
          { session, runValidators: true },
        );
        if (result.modifiedCount !== 1) {
          throw new Error(
            'Lifecycle operation changed before candidate commit',
          );
        }
      },
      { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
    );
  } finally {
    await session.endSession();
  }
};
