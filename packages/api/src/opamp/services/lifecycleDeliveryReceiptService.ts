import { z } from 'zod';

import {
  decodeDeliveryReceipt,
  type DeliveryReceipt,
  DeliveryReceiptSchema,
} from '@/lifecycle/deliveryReceiptContract';
import { finishAppliedOperation } from '@/lifecycle/pipelineLifecycleCommit';
import { SwitchReceiptSchema } from '@/lifecycle/quiesceContract';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import type {
  LifecycleCustomMessage,
  LifecycleGatewayIdentity,
} from '@/opamp/services/lifecycleReceiptBridgeSupport';

const deliveryDenominatorSchema = z
  .object({
    candidate: z.object({ revision: z.number().int().positive() }),
    sinks: z.array(z.string()),
    receipts: z.array(SwitchReceiptSchema),
    deliveryReceipts: z.array(DeliveryReceiptSchema).default([]),
  })
  .passthrough();

export const acceptLifecycleDeliveryReceipt = async (
  identity: LifecycleGatewayIdentity,
  message: LifecycleCustomMessage,
): Promise<DeliveryReceipt> => {
  if (
    message.capability !== 'io.clicksec.lifecycle.v1' ||
    message.data == null
  ) {
    throw new Error('Unsupported lifecycle custom message');
  }
  const receipt = decodeDeliveryReceipt(Buffer.from(message.data));
  if (
    receipt.teamId !== identity.teamId ||
    receipt.gatewayId !== identity.gatewayId ||
    receipt.incarnation !== identity.incarnation
  ) {
    throw new Error('Lifecycle receipt transport identity mismatch');
  }
  const operation = await PipelineLifecycleOperationModel.findOne({
    _id: receipt.operationId,
    team: identity.teamId,
    pipeline: receipt.pipelineId,
    active: true,
    state: 'applying',
    'denominator.members': {
      $elemMatch: {
        gatewayId: identity.gatewayId,
        incarnation: identity.incarnation,
      },
    },
  });
  if (operation == null) {
    throw new Error('Lifecycle delivery operation not found');
  }
  const denominator = deliveryDenominatorSchema.parse(operation.denominator);
  const switched = denominator.receipts.find(
    item =>
      item.gatewayId === receipt.gatewayId &&
      item.incarnation === receipt.incarnation,
  );
  if (
    switched == null ||
    switched.commandId !== receipt.commandId ||
    receipt.revision !== denominator.candidate.revision ||
    receipt.terminalThroughSequence < switched.lastOldSequence ||
    JSON.stringify([...receipt.sinks].sort()) !==
      JSON.stringify([...denominator.sinks].sort())
  ) {
    throw new Error('Delivery receipt does not cover the frozen operation');
  }
  const existing = denominator.deliveryReceipts.find(
    item =>
      item.gatewayId === receipt.gatewayId &&
      item.incarnation === receipt.incarnation,
  );
  if (existing != null) {
    if (JSON.stringify(existing) !== JSON.stringify(receipt)) {
      throw new Error('Lifecycle delivery receipt conflicts');
    }
    await finishAppliedOperation(operation._id);
    return existing;
  }
  const result = await PipelineLifecycleOperationModel.updateOne(
    {
      _id: operation._id,
      active: true,
      state: 'applying',
      stateVersion: operation.stateVersion,
      'denominator.deliveryReceipts': {
        $not: {
          $elemMatch: {
            gatewayId: receipt.gatewayId,
            incarnation: receipt.incarnation,
          },
        },
      },
    },
    { $push: { 'denominator.deliveryReceipts': receipt } },
    { runValidators: true },
  );
  if (result.modifiedCount !== 1) {
    throw new Error('Lifecycle delivery receipt changed before commit');
  }
  await finishAppliedOperation(operation._id);
  return receipt;
};
