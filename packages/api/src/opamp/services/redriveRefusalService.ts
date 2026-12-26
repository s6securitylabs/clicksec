import { PipelineDeliveryRepairModel } from '@/models/pipelineDeliveryRepair';
import type {
  LifecycleCustomMessage,
  LifecycleGatewayIdentity,
} from '@/opamp/services/lifecycleReceiptBridgeSupport';
import {
  decodeRedriveRefusal,
  type RedriveRefusal,
} from '@/opamp/services/redriveRefusalProtocol';

export async function acceptRedriveRefusal(
  identity: LifecycleGatewayIdentity,
  message: LifecycleCustomMessage,
): Promise<RedriveRefusal> {
  if (
    message.capability !== 'io.clicksec.lifecycle.v1' ||
    message.type !== 'redrive-refusal' ||
    message.data == null
  ) {
    throw new Error('Unsupported redrive refusal');
  }
  const refusal = decodeRedriveRefusal(Buffer.from(message.data));
  if (
    refusal.teamId !== identity.teamId ||
    refusal.gatewayId !== identity.gatewayId ||
    refusal.incarnation !== identity.incarnation
  ) {
    throw new Error('Redrive refusal transport owner mismatch');
  }
  const repair = await PipelineDeliveryRepairModel.findOne({
    team: identity.teamId,
    pipeline: refusal.pipelineId,
    commandId: refusal.commandId,
    gatewayId: refusal.gatewayId,
    incarnation: refusal.incarnation,
    sequence: refusal.sequence,
    eventId: refusal.eventId,
    sink: refusal.sink,
    expectedAttempts: refusal.expectedAttempts,
    actorUserId: refusal.actorUserId,
    reason: refusal.reason,
  });
  if (repair == null)
    throw new Error('Redrive refusal has no matching durable operator intent');
  if (repair.status === 'rejected') {
    if (repair.refusalCode !== refusal.code) {
      throw new Error('Redrive refusal conflicts with durable evidence');
    }
    return refusal;
  }
  const updated = await PipelineDeliveryRepairModel.updateOne(
    {
      _id: repair._id,
      team: identity.teamId,
      status: { $in: ['intent', 'cancelled'] },
    },
    {
      $set: {
        status: 'rejected',
        refusalCode: refusal.code,
        refusalObservedAtUnixNano: refusal.observedAtUnixNano,
      },
    },
    { runValidators: true },
  );
  if (updated.modifiedCount !== 1) {
    const raced = await PipelineDeliveryRepairModel.findOne({
      _id: repair._id,
      team: identity.teamId,
    });
    if (raced?.status !== 'rejected' || raced.refusalCode !== refusal.code) {
      throw new Error('Redrive refusal changed before durable commit');
    }
  }
  return refusal;
}
