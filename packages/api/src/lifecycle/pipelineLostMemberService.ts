import mongoose from 'mongoose';

import {
  freezeQuiesceDenominator,
  parseLostMemberDecision,
  type QuiesceDenominator,
  SwitchReceiptSchema,
} from '@/lifecycle/quiesceContract';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import type { VersionHistoryActor } from '@/models/versionHistory';

export const parseStoredQuiesceDenominator = (
  input: unknown,
): QuiesceDenominator => {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Lifecycle denominator is invalid');
  }
  const record: Record<string, unknown> = Object.fromEntries(
    Object.entries(input),
  );
  const {
    receipts: _receipts,
    lostMembers: _lostMembers,
    applyOffers: _applyOffers,
    applyReceipts: _applyReceipts,
    deliveryReceipts: _deliveryReceipts,
    ...frozen
  } = record;
  const denominator = {
    ...freezeQuiesceDenominator(frozen),
    receipts: Array.isArray(record.receipts)
      ? record.receipts.map(receipt => SwitchReceiptSchema.parse(receipt))
      : [],
    lostMembers: [],
  };
  return {
    ...denominator,
    lostMembers: Array.isArray(record.lostMembers)
      ? record.lostMembers.map(decision =>
          parseLostMemberDecision(decision, denominator),
        )
      : [],
  };
};

export const recordLostPipelineMember = async (input: {
  teamId: string;
  pipelineId: string;
  operationId: string;
  actor: VersionHistoryActor;
  request: Record<string, unknown>;
  at?: Date;
}) => {
  if (!mongoose.Types.ObjectId.isValid(input.operationId)) return null;
  const operation = await PipelineLifecycleOperationModel.findOne({
    _id: input.operationId,
    team: input.teamId,
    pipeline: input.pipelineId,
    active: true,
    state: { $in: ['quiescing', 'applying'] },
  });
  if (operation == null) return null;
  const denominator = parseStoredQuiesceDenominator(operation.denominator);
  const at = input.at ?? new Date();
  const decision = parseLostMemberDecision(
    { ...input.request, actor: input.actor, decidedAt: at.toISOString() },
    denominator,
  );
  // The request's archive/source and sink counts are operator claims. No
  // trusted recovery adapter currently verifies them against durable data.
  // Keep the frozen member blocking apply until that verification exists.
  if (decision.disposition === 'recovered_and_retired') {
    throw new Error('Verified lost-member recovery is unavailable');
  }
  const deadline = new Date(decision.deadline);
  if (
    deadline.getTime() <= at.getTime() ||
    deadline.getTime() > operation.originalDeadline.getTime()
  ) {
    throw new Error('Lost-member decision deadline exceeds recovery horizon');
  }
  const existing = denominator.lostMembers.find(
    item =>
      item.member.gatewayId === decision.member.gatewayId &&
      item.member.incarnation === decision.member.incarnation,
  );
  if (existing != null) return operation;

  const terminal = decision.disposition === 'irrecoverable_data_loss';
  const updated = await PipelineLifecycleOperationModel.findOneAndUpdate(
    {
      _id: operation._id,
      team: input.teamId,
      stateVersion: operation.stateVersion,
      'denominator.lostMembers': {
        $not: {
          $elemMatch: {
            'member.gatewayId': decision.member.gatewayId,
            'member.incarnation': decision.member.incarnation,
          },
        },
      },
    },
    {
      $push: { 'denominator.lostMembers': decision },
      ...(terminal
        ? {
            $set: {
              state: 'irrecoverable_data_loss',
              stateVersion: operation.stateVersion + 1,
              active: false,
            },
          }
        : {}),
    },
    { new: true, runValidators: true },
  );
  if (updated == null) throw new Error('Lost-member decision changed');
  return updated;
};

export const requestLostPipelineMemberReturn = async (input: {
  teamId: string;
  pipelineId: string;
  operationId: string;
  actor: VersionHistoryActor;
  member: { gatewayId: string; incarnation: string };
  reason: string;
  at?: Date;
}) => {
  const at = input.at ?? new Date();
  const operation = await PipelineLifecycleOperationModel.findOne({
    _id: input.operationId,
    team: input.teamId,
    pipeline: input.pipelineId,
    active: true,
    state: { $in: ['quiescing', 'applying'] },
  });
  if (operation == null) return null;
  return recordLostPipelineMember({
    teamId: input.teamId,
    pipelineId: input.pipelineId,
    operationId: input.operationId,
    actor: input.actor,
    at,
    request: {
      member: input.member,
      disposition: 'return_required',
      reason: input.reason,
      deadline: operation.originalDeadline.toISOString(),
      credentialFenced: false,
      sinks: [],
    },
  });
};
