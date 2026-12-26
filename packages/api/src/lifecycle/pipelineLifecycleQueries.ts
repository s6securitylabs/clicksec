import mongoose from 'mongoose';

import { PipelineLifecycleStoreError } from '@/lifecycle/pipelineLifecycleStore';
import {
  type IPipelineLifecycleOperation,
  PipelineLifecycleOperationModel,
} from '@/models/pipelineLifecycleOperation';
import type { VersionHistoryActor } from '@/models/versionHistory';

const MAX_OPERATION_LIST = 50;

export const listLifecycleOperations = (input: {
  teamId: string;
  pipelineId: string;
}) =>
  PipelineLifecycleOperationModel.find({
    team: input.teamId,
    pipeline: input.pipelineId,
  })
    .sort({ createdAt: -1, _id: -1 })
    .limit(MAX_OPERATION_LIST);

type LifecycleOperation =
  mongoose.HydratedDocument<IPipelineLifecycleOperation>;

const isLeftoverNativeExport = (operation: LifecycleOperation) =>
  operation.kind === 'export' &&
  operation.horizon.profile === 'native-snapshot';

/**
 * The worker for "native-snapshot" exports has been removed. An unfinished one
 * would otherwise stay active and block every later operation on its pipeline,
 * so cancelling it closes it at once.
 */
const closeLeftoverNativeExport = async (
  current: LifecycleOperation,
  input: { actor: VersionHistoryActor; reason: string; at?: Date },
) => {
  const at = input.at ?? new Date();
  const stateVersion = current.stateVersion + 1;
  const closed = await PipelineLifecycleOperationModel.findOneAndUpdate(
    {
      _id: current._id,
      team: current.team,
      active: true,
      stateVersion: current.stateVersion,
    },
    {
      $set: {
        state: 'cancelled',
        stateVersion,
        active: false,
        ...(current.cancel == null
          ? {
              cancel: {
                requestedAt: at,
                actor: input.actor,
                reason: input.reason,
              },
            }
          : {}),
      },
      $push: {
        history: {
          from: current.state,
          to: 'cancelled',
          stateVersion,
          at,
          actor: input.actor,
          reason: input.reason,
        },
      },
    },
    { new: true, runValidators: true },
  );
  if (closed != null) return closed;
  throw new PipelineLifecycleStoreError(
    'Lifecycle operation changed before it could be cancelled',
    'lifecycle-cancel-conflict',
    409,
  );
};

export const requestLifecycleCancellation = async (input: {
  teamId: string;
  pipelineId: string;
  operationId: string;
  actor: VersionHistoryActor;
  reason: string;
  at?: Date;
}) => {
  if (!mongoose.Types.ObjectId.isValid(input.operationId)) {
    throw new PipelineLifecycleStoreError(
      'Lifecycle operation not found',
      'lifecycle-operation-not-found',
      404,
    );
  }
  const current = await PipelineLifecycleOperationModel.findOne({
    _id: input.operationId,
    team: input.teamId,
    pipeline: input.pipelineId,
  });
  if (current == null) {
    throw new PipelineLifecycleStoreError(
      'Lifecycle operation not found',
      'lifecycle-operation-not-found',
      404,
    );
  }
  if (!current.active) {
    throw new PipelineLifecycleStoreError(
      'Completed lifecycle operations cannot be cancelled',
      'lifecycle-already-completed',
      409,
    );
  }
  if (isLeftoverNativeExport(current))
    return closeLeftoverNativeExport(current, input);
  if (current.cancel != null) {
    if (current.cancel.reason === input.reason) return current;
    throw new PipelineLifecycleStoreError(
      'Lifecycle cancellation conflicts with existing intent',
      'lifecycle-cancel-conflict',
      409,
    );
  }
  const at = input.at ?? new Date();
  const updated = await PipelineLifecycleOperationModel.findOneAndUpdate(
    {
      _id: current._id,
      team: input.teamId,
      pipeline: input.pipelineId,
      stateVersion: current.stateVersion,
      active: true,
      cancel: { $exists: false },
    },
    {
      $set: {
        cancel: { requestedAt: at, actor: input.actor, reason: input.reason },
      },
      $push: {
        history: {
          from: current.state,
          to: current.state,
          stateVersion: current.stateVersion,
          at,
          actor: input.actor,
          reason: input.reason,
        },
      },
    },
    { new: true, runValidators: true },
  );
  if (updated != null) return updated;

  const raced = await PipelineLifecycleOperationModel.findOne({
    _id: current._id,
    team: input.teamId,
    pipeline: input.pipelineId,
  });
  if (raced?.cancel?.reason === input.reason) return raced;
  throw new PipelineLifecycleStoreError(
    'Lifecycle cancellation conflicts with existing intent',
    'lifecycle-cancel-conflict',
    409,
  );
};
