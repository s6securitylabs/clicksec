import { buildLifecycleCommandIntent } from '@/lifecycle/pipelineLifecycleCommandOutbox';
import { finishAppliedOperation } from '@/lifecycle/pipelineLifecycleCommit';
import {
  allLifecycleMembersRecorded,
  LifecycleApplyRecordSchema,
  type LifecycleConfigRecord,
  LifecycleProgressDenominatorSchema,
  sameLifecycleMember,
  stopUnsafeLifecycleAdvance,
} from '@/lifecycle/pipelineLifecycleProgress';
import type { PipelineLifecycleCommand } from '@/models/pipelineLifecycleOperation';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';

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

export const advanceLifecycleAfterSwitchReceipt = async (
  operationId: string,
) => {
  const current = await PipelineLifecycleOperationModel.findOne({
    _id: operationId,
    active: true,
    state: 'quiescing',
  });
  if (current == null) return;
  if (await stopUnsafeLifecycleAdvance(current)) return;
  const denominator = LifecycleProgressDenominatorSchema.parse(
    current.denominator,
  );
  if (
    !allLifecycleMembersRecorded(
      denominator.members,
      denominator.receipts,
      denominator.lostMembers,
    )
  )
    return;

  const at = new Date();
  const applyCommand = buildLifecycleCommandIntent(current._id.toString(), {
    kind: 'apply',
    stateVersion: 4,
    adapter: 'pipeline',
    target: 'candidate-revision',
    parameterDigest: current.intentDigest,
    expectedRemotePrecondition: `pipeline-version-${current.expectedPipelineVersion}`,
  });
  const receiptIdentity = denominator.receipts
    .map(receipt => receipt.gatewayId)
    .sort()
    .join(',');
  const commands = current.commands.map((command, index) =>
    index === 0
      ? {
          ...plainCommand(command),
          status: 'receipted' as const,
          remoteIdentity: receiptIdentity,
        }
      : plainCommand(command),
  );
  commands.push(applyCommand);
  await PipelineLifecycleOperationModel.updateOne(
    {
      _id: current._id,
      active: true,
      state: 'quiescing',
      stateVersion: current.stateVersion,
    },
    {
      $set: {
        state: 'applying',
        stateVersion: 4,
        commands,
      },
      $push: {
        history: {
          $each: [
            {
              from: 'quiescing',
              to: 'draining',
              stateVersion: 3,
              at,
              actor: current.actor,
              reason:
                'Every selected gateway preserved its prior delivery boundary',
            },
            {
              from: 'draining',
              to: 'applying',
              stateVersion: 4,
              at,
              actor: current.actor,
              reason: 'Offering the candidate to every selected gateway',
              commandId: applyCommand.commandId,
            },
          ],
        },
      },
    },
    { runValidators: true },
  );
};

const applyingOperationForMember = (input: LifecycleConfigRecord) =>
  PipelineLifecycleOperationModel.findOne({
    team: input.teamId,
    active: true,
    state: 'applying',
    'denominator.members': {
      $elemMatch: {
        gatewayId: input.gatewayId,
        incarnation: input.incarnation,
      },
    },
  });

export const recordLifecycleConfigOffer = async (
  input: LifecycleConfigRecord,
) => {
  const { teamId: _teamId, ...record } = input;
  const parsed = LifecycleApplyRecordSchema.parse(record);
  const operation = await applyingOperationForMember(input);
  if (operation == null) return;
  if (await stopUnsafeLifecycleAdvance(operation)) return;
  const denominator = LifecycleProgressDenominatorSchema.parse(
    operation.denominator,
  );
  const existing = denominator.applyOffers.find(record =>
    sameLifecycleMember(record, parsed),
  );
  if (existing != null) {
    if (existing.configHash !== parsed.configHash) {
      throw new Error('Lifecycle candidate offer changed for selected gateway');
    }
    return;
  }
  const result = await PipelineLifecycleOperationModel.updateOne(
    {
      _id: operation._id,
      active: true,
      state: 'applying',
      stateVersion: operation.stateVersion,
      'denominator.applyOffers': {
        $not: {
          $elemMatch: {
            gatewayId: parsed.gatewayId,
            incarnation: parsed.incarnation,
          },
        },
      },
    },
    { $push: { 'denominator.applyOffers': parsed } },
    { runValidators: true },
  );
  if (result.modifiedCount !== 1) {
    const raced = await applyingOperationForMember(input);
    const racedOffer =
      raced == null
        ? undefined
        : LifecycleProgressDenominatorSchema.parse(
            raced.denominator,
          ).applyOffers.find(record => sameLifecycleMember(record, parsed));
    if (racedOffer?.configHash !== parsed.configHash) {
      throw new Error(
        'Lifecycle candidate offer changed before durable commit',
      );
    }
  }
};

export const recordLifecycleConfigApplied = async (
  input: LifecycleConfigRecord,
) => {
  const { teamId: _teamId, ...record } = input;
  const parsed = LifecycleApplyRecordSchema.parse(record);
  const operation = await applyingOperationForMember(input);
  if (operation == null) return;
  if (await stopUnsafeLifecycleAdvance(operation)) return;
  const denominator = LifecycleProgressDenominatorSchema.parse(
    operation.denominator,
  );
  const offer = denominator.applyOffers.find(record =>
    sameLifecycleMember(record, parsed),
  );
  if (offer?.configHash !== parsed.configHash) {
    // A restarting collector reports its previously applied hash before it can
    // receive the current offer. Preserve the operation and ignore that stale
    // status; only an exact match is ever recorded as an apply receipt.
    return;
  }
  const existing = denominator.applyReceipts.find(record =>
    sameLifecycleMember(record, parsed),
  );
  if (existing != null) {
    if (existing.configHash !== parsed.configHash) {
      throw new Error('Lifecycle applied hash conflicts with durable receipt');
    }
  } else {
    await PipelineLifecycleOperationModel.updateOne(
      {
        _id: operation._id,
        active: true,
        state: 'applying',
        stateVersion: operation.stateVersion,
        'denominator.applyReceipts': {
          $not: {
            $elemMatch: {
              gatewayId: parsed.gatewayId,
              incarnation: parsed.incarnation,
            },
          },
        },
      },
      { $push: { 'denominator.applyReceipts': parsed } },
      { runValidators: true },
    );
  }
  await finishAppliedOperation(operation._id);
};
