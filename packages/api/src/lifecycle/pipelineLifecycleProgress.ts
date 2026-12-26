import type mongoose from 'mongoose';
import { z } from 'zod';

import { DeliveryReceiptSchema } from '@/lifecycle/deliveryReceiptContract';
import { lifecycleAdvanceBlock } from '@/lifecycle/pipelineLifecycleAdvanceGuard';
import {
  GatewayMemberSchema,
  LostMemberDecisionSchema,
} from '@/lifecycle/quiesceContract';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const advanceHorizonSchema = z
  .object({
    earliestRequiredAt: z.coerce.date(),
    retentionMs: z.number().positive(),
    safetyMarginMs: z.number().nonnegative(),
  })
  .passthrough();
const memberSchema = GatewayMemberSchema.extend({}).strict();
export const LifecycleApplyRecordSchema = memberSchema.extend({
  configHash: digestSchema,
});
export const LifecycleProgressDenominatorSchema = z
  .object({
    members: z.array(memberSchema).min(1).max(256),
    receipts: z.array(z.object({ gatewayId: z.string() }).passthrough()),
    applyOffers: z.array(LifecycleApplyRecordSchema).default([]),
    applyReceipts: z.array(LifecycleApplyRecordSchema).default([]),
    deliveryReceipts: z.array(DeliveryReceiptSchema).default([]),
    lostMembers: z.array(LostMemberDecisionSchema).default([]),
  })
  .passthrough();

export type LifecycleConfigRecord = z.infer<
  typeof LifecycleApplyRecordSchema
> & { teamId: string };

export const sameLifecycleMember = (
  left: { gatewayId: string; incarnation: string },
  right: { gatewayId: string; incarnation: string },
) =>
  left.gatewayId === right.gatewayId && left.incarnation === right.incarnation;

export const allLifecycleMembersRecorded = (
  members: Array<{ gatewayId: string; incarnation: string }>,
  records: Array<{ gatewayId: string; incarnation?: string }>,
  _unverifiedLostMembers: Array<{
    member: { gatewayId: string; incarnation: string };
    disposition: string;
  }> = [],
) =>
  // An existing retirement claim is not a trusted recovery receipt. Keep the
  // member in the frozen denominator until a verifier can supply real evidence.
  members.every(member =>
    records.some(
      record =>
        record.gatewayId === member.gatewayId &&
        record.incarnation === member.incarnation,
    ),
  );

export const stopUnsafeLifecycleAdvance = async (
  operation: {
    _id: unknown;
    state: string;
    stateVersion: number;
    actor: unknown;
    cancel?: unknown;
    originalDeadline: Date;
    horizon: unknown;
  },
  options: {
    session?: mongoose.ClientSession;
    candidateCommit?: boolean;
  } = {},
) => {
  const blocked = lifecycleAdvanceBlock({
    cancelRequested: operation.cancel != null,
    originalDeadline: operation.originalDeadline,
    horizon: advanceHorizonSchema.parse(operation.horizon),
  });
  if (blocked == null) return false;
  await PipelineLifecycleOperationModel.updateOne(
    { _id: operation._id, active: true, stateVersion: operation.stateVersion },
    {
      $set: {
        state: blocked,
        stateVersion: operation.stateVersion + 1,
        active: blocked === 'cancelling',
      },
      $push: {
        history: {
          from: operation.state,
          to: blocked,
          stateVersion: operation.stateVersion + 1,
          at: new Date(),
          actor: operation.actor,
          reason:
            blocked === 'cancelling'
              ? `Cancellation stopped ${options.candidateCommit ? 'candidate commit' : 'lifecycle advancement'}`
              : `The recoverable delivery horizon expired${options.candidateCommit ? ' before candidate commit' : ''}`,
        },
      },
    },
    { session: options.session, runValidators: true },
  );
  return true;
};
