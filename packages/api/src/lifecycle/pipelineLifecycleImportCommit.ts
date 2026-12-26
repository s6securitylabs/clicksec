import mongoose from 'mongoose';

import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';

export const completeVerifiedImportInSession = async (
  input: { operationId: string; teamId: string; pipelineId: string },
  session: mongoose.ClientSession,
) => {
  const operation = await PipelineLifecycleOperationModel.findOne({
    _id: input.operationId,
    team: input.teamId,
    pipeline: input.pipelineId,
    active: true,
    state: 'verifying',
    'mutation.kind': 'import',
  }).session(session);
  if (operation == null) {
    throw new Error('Verified lifecycle import operation not found');
  }
  const at = new Date();
  const result = await PipelineLifecycleOperationModel.updateOne(
    { _id: operation._id, stateVersion: operation.stateVersion, active: true },
    {
      $set: { state: 'completed', stateVersion: 7, active: false },
      $push: {
        history: {
          $each: [
            {
              from: 'verifying',
              to: 'replaying',
              stateVersion: 6,
              at,
              actor: operation.actor,
              reason:
                'The signed import, encrypted settings and history committed atomically',
            },
            {
              from: 'replaying',
              to: 'completed',
              stateVersion: 7,
              at,
              actor: operation.actor,
              reason: 'Held delivery resumed after the verified import commit',
            },
          ],
        },
      },
    },
    { session, runValidators: true },
  );
  if (result.modifiedCount !== 1) {
    throw new Error('Verified lifecycle import changed before commit');
  }
};
