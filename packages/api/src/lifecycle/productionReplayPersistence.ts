import mongoose, { Schema } from 'mongoose';

import type { ReplayHorizon, ReplayReceipt } from '@/lifecycle/replayContract';
import type { ReplayCoordinatorDependencies } from '@/lifecycle/replayCoordinator';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';

type ReplayLock = {
  team: mongoose.Types.ObjectId;
  pipeline: mongoose.Types.ObjectId;
  destinationId: string;
  horizonDigest: string;
  operation: mongoose.Types.ObjectId;
};

type ReplayCommandRecord = {
  team: mongoose.Types.ObjectId;
  pipeline: mongoose.Types.ObjectId;
  operation: mongoose.Types.ObjectId;
  commandId: string;
  horizonDigest: string;
  chunkIndex: number;
  parameterDigest: string;
  receiptNonce?: string;
  status: 'intent' | 'issued' | 'ambiguous' | 'receipted';
  receipt?: ReplayReceipt;
};

const replayLockSchema = new Schema<ReplayLock>(
  {
    team: { type: Schema.Types.ObjectId, required: true, immutable: true },
    pipeline: { type: Schema.Types.ObjectId, required: true, immutable: true },
    destinationId: { type: String, required: true, immutable: true },
    horizonDigest: {
      type: String,
      match: /^[a-f0-9]{64}$/,
      required: true,
      immutable: true,
    },
    operation: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: true, strict: 'throw' },
);
replayLockSchema.index(
  { team: 1, pipeline: 1, destinationId: 1, horizonDigest: 1 },
  { unique: true },
);

const replayCommandSchema = new Schema<ReplayCommandRecord>(
  {
    team: { type: Schema.Types.ObjectId, required: true, immutable: true },
    pipeline: { type: Schema.Types.ObjectId, required: true, immutable: true },
    operation: { type: Schema.Types.ObjectId, required: true, immutable: true },
    commandId: {
      type: String,
      match: /^[a-f0-9]{64}$/,
      required: true,
      immutable: true,
    },
    horizonDigest: {
      type: String,
      match: /^[a-f0-9]{64}$/,
      required: true,
      immutable: true,
    },
    chunkIndex: { type: Number, min: 0, required: true, immutable: true },
    parameterDigest: {
      type: String,
      match: /^[a-f0-9]{64}$/,
      required: true,
      immutable: true,
    },
    receiptNonce: {
      type: String,
      match: /^[a-f0-9]{64}$/,
      immutable: true,
    },
    status: {
      type: String,
      enum: ['intent', 'issued', 'ambiguous', 'receipted'],
      required: true,
    },
    receipt: { type: Schema.Types.Mixed },
  },
  { timestamps: true, strict: 'throw' },
);
replayCommandSchema.index({ commandId: 1 }, { unique: true });
replayCommandSchema.index({ team: 1, pipeline: 1, operation: 1 });

const ReplayLockModel = mongoose.modelNames().includes('PipelineReplayLock')
  ? mongoose.model<ReplayLock>('PipelineReplayLock')
  : mongoose.model<ReplayLock>('PipelineReplayLock', replayLockSchema);
const ReplayCommandModel = mongoose
  .modelNames()
  .includes('PipelineReplayCommand')
  ? mongoose.model<ReplayCommandRecord>('PipelineReplayCommand')
  : mongoose.model<ReplayCommandRecord>(
      'PipelineReplayCommand',
      replayCommandSchema,
    );

export function createMongoReplayPersistence(input: {
  horizon: ReplayHorizon;
  operationId: string;
}): Pick<ReplayCoordinatorDependencies, 'lock' | 'commands'> {
  const owner = {
    team: input.horizon.owner.teamId,
    pipeline: input.horizon.owner.pipelineId,
    operation: input.operationId,
  };
  return {
    lock: {
      acquire: async lock => {
        try {
          await ReplayLockModel.create({
            ...owner,
            destinationId: lock.destinationId,
            horizonDigest: lock.horizonDigest,
          });
          return 'acquired';
        } catch (error) {
          if (
            error != null &&
            typeof error === 'object' &&
            Reflect.get(error, 'code') === 11000
          ) {
            const existing = await ReplayLockModel.findOne({
              team: owner.team,
              pipeline: owner.pipeline,
              destinationId: lock.destinationId,
              horizonDigest: lock.horizonDigest,
            });
            if (existing?.operation.toString() === input.operationId)
              return 'acquired';
            if (existing == null) return 'rejected';
            const previous = await PipelineLifecycleOperationModel.findOne({
              _id: existing.operation,
              team: owner.team,
              pipeline: owner.pipeline,
              active: false,
              state: 'completed',
            });
            if (previous == null) return 'rejected';
            const replaced = await ReplayLockModel.updateOne(
              { _id: existing._id, operation: existing.operation },
              { $set: { operation: input.operationId } },
            );
            return replaced.modifiedCount === 1 ? 'acquired' : 'rejected';
          }
          throw error;
        }
      },
    },
    commands: {
      find: async commandId => {
        const command = await ReplayCommandModel.findOne({
          ...owner,
          commandId,
        });
        if (command == null) return undefined;
        return {
          commandId: command.commandId,
          receiptNonce: command.receiptNonce,
          status: command.status,
          ...(command.receipt == null ? {} : { receipt: command.receipt }),
        };
      },
      persistIntent: async command => {
        if (command.operationId !== input.operationId) {
          throw new Error('Replay command operation does not match the owner');
        }
        const { operationId: _operationId, ...fields } = command;
        await ReplayCommandModel.create({
          ...owner,
          ...fields,
          status: 'intent',
        });
        await PipelineLifecycleOperationModel.updateOne(
          {
            _id: input.operationId,
            team: owner.team,
            pipeline: owner.pipeline,
          },
          { $set: { 'horizon.destinationEffect': 'intent' } },
        );
      },
      markIssued: async commandId => {
        const result = await ReplayCommandModel.updateOne(
          { ...owner, commandId, status: 'intent' },
          { $set: { status: 'issued' } },
        );
        if (result.modifiedCount !== 1)
          throw new Error('Replay command changed before issue');
        await PipelineLifecycleOperationModel.updateOne(
          {
            _id: input.operationId,
            team: owner.team,
            pipeline: owner.pipeline,
          },
          { $set: { 'horizon.destinationEffect': 'issued' } },
        );
      },
      markAmbiguous: async commandId => {
        const result = await ReplayCommandModel.updateOne(
          { ...owner, commandId, status: 'issued' },
          { $set: { status: 'ambiguous' } },
        );
        if (result.modifiedCount !== 1) {
          throw new Error('Replay command changed before ambiguity record');
        }
      },
      persistReceipt: async receipt => {
        const result = await ReplayCommandModel.updateOne(
          {
            ...owner,
            commandId: receipt.commandId,
            status: { $in: ['issued', 'ambiguous'] },
          },
          { $set: { status: 'receipted', receipt } },
        );
        if (result.modifiedCount !== 1) {
          throw new Error('Replay receipt changed before durable commit');
        }
      },
    },
  };
}
