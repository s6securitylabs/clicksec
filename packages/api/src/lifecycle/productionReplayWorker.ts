import mongoose from 'mongoose';

import type { PipelineLifecycleState } from '@/lifecycle/pipelineLifecycleSchema';
import {
  parseReplayHorizon,
  type ReplayHorizon,
  type ReplayReceipt,
} from '@/lifecycle/replayContract';
import {
  coordinateReplayChunk,
  ReplayCoordinationError,
  type ReplayCoordinatorDependencies,
} from '@/lifecycle/replayCoordinator';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';

type ReplayWorkItem = Readonly<{
  id: string;
  teamId: string;
  pipelineId: string;
  stateVersion: number;
  horizon: ReplayHorizon;
}>;

export type ProductionReplayWorkerStore = Readonly<{
  expire(now: Date): Promise<boolean>;
  claim(input: {
    workerId: string;
    now: Date;
    leaseMs: number;
  }): Promise<ReplayWorkItem | null>;
  transition(input: {
    operationId: string;
    expectedStateVersion: number;
    workerId: string;
    to: Extract<
      PipelineLifecycleState,
      'completed' | 'recovering' | 'reconciliation_required'
    >;
    receipt?: ReplayReceipt;
  }): Promise<boolean>;
}>;

export async function runProductionReplayWorkerOnce(input: {
  store: ProductionReplayWorkerStore;
  workerId: string;
  now: Date;
  dependenciesFor(
    horizon: ReplayHorizon,
    operationId: string,
  ): Promise<ReplayCoordinatorDependencies>;
  leaseMs?: number;
}) {
  if (await input.store.expire(input.now)) return true;
  const operation = await input.store.claim({
    workerId: input.workerId,
    now: input.now,
    leaseMs: input.leaseMs ?? 30_000,
  });
  if (operation == null) return false;

  let to: 'completed' | 'recovering' | 'reconciliation_required';
  let receipt: ReplayReceipt | undefined;
  let dependencies: ReplayCoordinatorDependencies | undefined;
  try {
    const horizon = parseReplayHorizon(
      operation.horizon,
      operation.teamId,
      operation.pipelineId,
    );
    dependencies = await input.dependenciesFor(horizon, operation.id);
    const result = await coordinateReplayChunk({
      operationId: operation.id,
      state: 'replaying',
      authenticatedTeamId: operation.teamId,
      horizon,
      chunkIndex: 0,
      dependencies,
    });
    if (result.state === 'complete') {
      to = 'completed';
      receipt = result.receipt;
    } else if (result.state === 'recovering' || result.state === 'coalesced') {
      to = 'recovering';
    } else {
      to = 'reconciliation_required';
    }
  } catch (error) {
    to =
      error instanceof ReplayCoordinationError
        ? 'reconciliation_required'
        : 'recovering';
  } finally {
    try {
      await dependencies?.close?.();
    } catch {
      /* The recorded effect must still be transitioned after a close error. */
    }
  }
  await input.store.transition({
    operationId: operation.id,
    expectedStateVersion: operation.stateVersion,
    workerId: input.workerId,
    to,
    ...(receipt == null ? {} : { receipt }),
  });
  return true;
}

export class MongoProductionReplayWorkerStore
  implements ProductionReplayWorkerStore
{
  async expire(now: Date) {
    const candidate = await PipelineLifecycleOperationModel.findOne({
      active: true,
      kind: { $in: ['replay', 'restore'] },
      state: { $in: ['requested', 'recovering', 'replaying'] },
      $and: [
        {
          $or: [
            { originalDeadline: { $lte: now } },
            { cancel: { $exists: true } },
          ],
        },
        {
          $or: [
            { lease: { $exists: false } },
            { 'lease.expiresAt': { $lte: now } },
          ],
        },
      ],
    }).sort({ createdAt: 1 });
    if (candidate == null) return false;
    const stateVersion = candidate.stateVersion + 1;
    const issued = candidate.horizon.destinationEffect === 'issued';
    const to = issued
      ? 'reconciliation_required'
      : candidate.cancel != null
        ? 'cancelled'
        : 'failed';
    const result = await PipelineLifecycleOperationModel.updateOne(
      {
        _id: candidate._id,
        active: true,
        state: candidate.state,
        stateVersion: candidate.stateVersion,
        $or: [
          { originalDeadline: { $lte: now } },
          { cancel: { $exists: true } },
        ],
      },
      {
        $set: {
          state: to,
          stateVersion,
          active: issued,
        },
        $unset: { lease: 1 },
        $push: {
          history: {
            from: candidate.state,
            to,
            stateVersion,
            at: now,
            actor: candidate.actor,
            reason: issued
              ? 'Replay stopped after issue; retained source and destination require reconciliation'
              : candidate.cancel != null
                ? 'Replay cancelled before destination issue; retained source was preserved'
                : 'Replay deadline expired before issue; retained source was preserved',
          },
        },
      },
      { runValidators: true },
    );
    return result.modifiedCount === 1;
  }

  async claim(input: { workerId: string; now: Date; leaseMs: number }) {
    const leaseExpiresAt = new Date(input.now.getTime() + input.leaseMs);
    const candidate = await PipelineLifecycleOperationModel.findOne({
      active: true,
      kind: { $in: ['replay', 'restore'] },
      state: { $in: ['requested', 'recovering', 'replaying'] },
      originalDeadline: { $gt: input.now },
      $or: [
        { lease: { $exists: false } },
        { 'lease.expiresAt': { $lte: input.now } },
        { 'lease.owner': input.workerId },
      ],
    }).sort({ createdAt: 1 });
    if (candidate == null) return null;
    const from = candidate.state;
    const nextVersion =
      from === 'replaying'
        ? candidate.stateVersion
        : candidate.stateVersion + 1;
    const operation = await PipelineLifecycleOperationModel.findOneAndUpdate(
      {
        _id: candidate._id,
        active: true,
        state: from,
        stateVersion: candidate.stateVersion,
        $or: [
          { lease: { $exists: false } },
          { 'lease.expiresAt': { $lte: input.now } },
          { 'lease.owner': input.workerId },
        ],
      },
      {
        $set: {
          state: 'replaying',
          stateVersion: nextVersion,
          'lease.owner': input.workerId,
          'lease.expiresAt': leaseExpiresAt,
        },
        $inc: { 'lease.attempt': 1 },
        ...(from === 'replaying'
          ? {}
          : {
              $push: {
                history: {
                  from,
                  to: 'replaying',
                  stateVersion: nextVersion,
                  at: input.now,
                  actor: candidate.actor,
                  reason: 'Started the recorded bounded replay or restore',
                },
              },
            }),
      },
      { new: true, runValidators: true },
    );
    if (operation == null) return null;
    return {
      id: operation._id.toString(),
      teamId: operation.team.toString(),
      pipelineId: operation.pipeline.toString(),
      stateVersion: operation.stateVersion,
      horizon: parseReplayHorizon(
        (({ finalReceipt: _receipt, destinationEffect: _effect, ...horizon }) =>
          horizon)(operation.horizon),
        operation.team.toString(),
        operation.pipeline.toString(),
      ),
    };
  }

  async transition(input: {
    operationId: string;
    expectedStateVersion: number;
    workerId: string;
    to: 'completed' | 'recovering' | 'reconciliation_required';
    receipt?: ReplayReceipt;
  }) {
    if (!mongoose.Types.ObjectId.isValid(input.operationId)) return false;
    const current = await PipelineLifecycleOperationModel.findOne({
      _id: input.operationId,
      active: true,
      state: 'replaying',
      stateVersion: input.expectedStateVersion,
      'lease.owner': input.workerId,
    });
    if (current == null) return false;
    const stateVersion = current.stateVersion + 1;
    const result = await PipelineLifecycleOperationModel.updateOne(
      {
        _id: current._id,
        active: true,
        state: 'replaying',
        stateVersion: current.stateVersion,
        'lease.owner': input.workerId,
      },
      {
        $set: {
          state: input.to,
          stateVersion,
          active: input.to !== 'completed',
          ...(input.receipt == null
            ? {}
            : { 'horizon.finalReceipt': input.receipt }),
        },
        $unset: { lease: 1 },
        $push: {
          history: {
            from: 'replaying',
            to: input.to,
            stateVersion,
            at: new Date(),
            actor: current.actor,
            reason:
              input.to === 'completed'
                ? 'Final destination reconciliation matched the bounded replay'
                : input.to === 'recovering'
                  ? 'The bounded replay result is ambiguous and must be looked up'
                  : 'The bounded replay requires operator reconciliation',
          },
        },
      },
      { runValidators: true },
    );
    return result.modifiedCount === 1;
  }
}
