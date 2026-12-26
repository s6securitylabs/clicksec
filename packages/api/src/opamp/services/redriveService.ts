import { randomBytes } from 'node:crypto';

import { z } from 'zod';

import { AgentModel } from '@/models/agent';
import { PipelineDeliveryRepairModel } from '@/models/pipelineDeliveryRepair';
import { PipelineFailureInventoryModel } from '@/models/pipelineFailureInventory';
import type {
  LifecycleCustomMessage,
  LifecycleGatewayIdentity,
} from '@/opamp/services/lifecycleReceiptBridgeSupport';
import { isMongoDuplicateKey } from '@/opamp/services/mongoDuplicateKey';
import { serializeRedrive } from '@/opamp/services/redrivePresentation';
import {
  decodeRedriveReceipt,
  encodeRedriveInstruction,
  type RedriveInstruction,
  type RedriveReceipt,
} from '@/opamp/services/redriveProtocol';
import {
  RedriveError,
  redriveIntentDigest,
  type RedriveRequest,
  RedriveRequestSchema,
} from '@/opamp/services/redriveRequest';

export async function createRedrive(input: {
  teamId: string;
  pipelineId: string;
  actorUserId: string;
  request: RedriveRequest;
}) {
  const request = RedriveRequestSchema.parse(input.request);
  const intentDigest = redriveIntentDigest(request, input.actorUserId);
  const prior = await PipelineDeliveryRepairModel.findOne({
    team: input.teamId,
    pipeline: input.pipelineId,
    idempotencyKey: request.idempotencyKey,
  });
  if (prior != null) {
    if (prior.intentDigest !== intentDigest)
      throw new RedriveError(
        'Repair intent conflicts with an existing command',
        'redrive-intent-conflict',
        409,
      );
    return { created: false, repair: serializeRedrive(prior) };
  }
  const gateway = await AgentModel.findOne({
    team: input.teamId,
    role: 'gateway',
    'labels.gateway-id': request.gatewayId,
    'labels.gateway-incarnation': request.incarnation,
  });
  if (gateway == null)
    throw new RedriveError(
      'Gateway not found for this team',
      'redrive-gateway-not-found',
      404,
    );
  const evidence = await PipelineFailureInventoryModel.exists({
    team: input.teamId,
    pipeline: input.pipelineId,
    gatewayId: request.gatewayId,
    incarnation: request.incarnation,
    status: 'completed',
    updatedAt: { $gte: new Date(Date.now() - 15 * 60_000) },
    entries: {
      $elemMatch: {
        sequence: request.sequence,
        eventId: request.eventId,
        sink: request.sink,
        attempts: request.expectedAttempts,
      },
    },
  });
  if (evidence == null)
    throw new RedriveError(
      'Recent exact failure inventory is required',
      'redrive-evidence-missing',
      409,
    );
  try {
    const repair = await PipelineDeliveryRepairModel.create({
      team: input.teamId,
      pipeline: input.pipelineId,
      commandId: randomBytes(32).toString('hex'),
      ...request,
      actorUserId: input.actorUserId,
      intentDigest,
      status: 'intent',
    });
    return { created: true, repair: serializeRedrive(repair) };
  } catch (error) {
    if (!isMongoDuplicateKey(error)) throw error;
    const raced = await PipelineDeliveryRepairModel.findOne({
      team: input.teamId,
      pipeline: input.pipelineId,
      idempotencyKey: request.idempotencyKey,
    });
    if (raced == null || raced.intentDigest !== intentDigest)
      throw new RedriveError(
        'Repair intent conflicts with an existing command',
        'redrive-intent-conflict',
        409,
      );
    return { created: false, repair: serializeRedrive(raced) };
  }
}

export async function getRedrive(
  teamId: string,
  pipelineId: string,
  commandId: string,
) {
  const repair = await PipelineDeliveryRepairModel.findOne({
    team: teamId,
    pipeline: pipelineId,
    commandId,
  });
  if (repair == null)
    throw new RedriveError(
      'Repair command not found',
      'redrive-not-found',
      404,
    );
  return serializeRedrive(repair);
}

// Suppress further offers. An already delivered command may still complete;
// a later exact receipt is accepted without erasing the cancellation audit.
export async function cancelRedrive(input: {
  teamId: string;
  pipelineId: string;
  commandId: string;
  actorUserId: string;
  reason: string;
}) {
  const reason = z.string().trim().min(1).max(512).parse(input.reason);
  const result = await PipelineDeliveryRepairModel.findOneAndUpdate(
    {
      team: input.teamId,
      pipeline: input.pipelineId,
      commandId: input.commandId,
      status: 'intent',
    },
    {
      $set: {
        status: 'cancelled',
        cancelledAt: new Date(),
        cancelReason: reason,
        cancelActorUserId: input.actorUserId,
      },
    },
    { new: true, runValidators: true },
  );
  if (result != null) return serializeRedrive(result);
  const prior = await PipelineDeliveryRepairModel.findOne({
    team: input.teamId,
    pipeline: input.pipelineId,
    commandId: input.commandId,
  });
  if (prior == null)
    throw new RedriveError(
      'Repair command not found',
      'redrive-not-found',
      404,
    );
  if (
    prior.status === 'cancelled' &&
    prior.cancelReason === reason &&
    prior.cancelActorUserId?.toString() === input.actorUserId
  )
    return serializeRedrive(prior);
  throw new RedriveError(
    'Repair command has already changed',
    'redrive-command-changed',
    409,
  );
}

export async function nextRedrive(identity: LifecycleGatewayIdentity) {
  const repair = await PipelineDeliveryRepairModel.findOne({
    team: identity.teamId,
    gatewayId: identity.gatewayId,
    incarnation: identity.incarnation,
    status: 'intent',
  }).sort({ createdAt: 1, _id: 1 });
  if (repair == null) return undefined;
  const command: RedriveInstruction = {
    commandId: repair.commandId,
    teamId: identity.teamId,
    pipelineId: repair.pipeline.toString(),
    gatewayId: repair.gatewayId,
    incarnation: repair.incarnation,
    sequence: repair.sequence,
    eventId: repair.eventId,
    sink: repair.sink,
    expectedAttempts: repair.expectedAttempts,
    actorUserId: repair.actorUserId.toString(),
    reason: repair.reason,
  };
  return {
    capability: 'io.clicksec.lifecycle.v1' as const,
    type: 'redrive-instruction' as const,
    data: encodeRedriveInstruction(command),
  };
}

export async function acceptRedriveReceipt(
  identity: LifecycleGatewayIdentity,
  message: LifecycleCustomMessage,
): Promise<RedriveReceipt> {
  if (
    message.capability !== 'io.clicksec.lifecycle.v1' ||
    message.type !== 'redrive-receipt' ||
    message.data == null
  )
    throw new Error('Unsupported redrive receipt');
  const receipt = decodeRedriveReceipt(Buffer.from(message.data));
  if (
    receipt.teamId !== identity.teamId ||
    receipt.gatewayId !== identity.gatewayId ||
    receipt.incarnation !== identity.incarnation
  )
    throw new Error('Redrive transport identity mismatch');
  const repair = await PipelineDeliveryRepairModel.findOne({
    team: identity.teamId,
    commandId: receipt.commandId,
  });
  if (
    repair == null ||
    repair.pipeline.toString() !== receipt.pipelineId ||
    repair.gatewayId !== receipt.gatewayId ||
    repair.incarnation !== receipt.incarnation ||
    repair.sequence !== receipt.sequence ||
    repair.eventId !== receipt.eventId ||
    repair.sink !== receipt.sink ||
    repair.expectedAttempts !== receipt.expectedAttempts ||
    repair.actorUserId.toString() !== receipt.actorUserId ||
    repair.reason !== receipt.reason
  )
    throw new Error('Redrive receipt has no matching durable operator intent');
  if (repair.status === 'receipted') {
    if (
      repair.priorRetryAfterUnixNano !== receipt.priorRetryAfterUnixNano ||
      repair.durableAtUnixNano !== receipt.durableAtUnixNano
    )
      throw new Error('Redrive receipt conflicts with durable evidence');
    return receipt;
  }
  const updated = await PipelineDeliveryRepairModel.updateOne(
    {
      _id: repair._id,
      team: identity.teamId,
      status: { $in: ['intent', 'cancelled', 'rejected'] },
    },
    {
      $set: {
        status: 'receipted',
        priorRetryAfterUnixNano: receipt.priorRetryAfterUnixNano,
        durableAtUnixNano: receipt.durableAtUnixNano,
      },
    },
    { runValidators: true },
  );
  if (updated.modifiedCount !== 1) {
    const raced = await PipelineDeliveryRepairModel.findOne({
      _id: repair._id,
      team: identity.teamId,
    });
    if (
      raced?.status !== 'receipted' ||
      raced.priorRetryAfterUnixNano !== receipt.priorRetryAfterUnixNano ||
      raced.durableAtUnixNano !== receipt.durableAtUnixNano
    )
      throw new Error('Redrive receipt changed before durable commit');
  }
  return receipt;
}
