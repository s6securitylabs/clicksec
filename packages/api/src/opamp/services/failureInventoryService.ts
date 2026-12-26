import { createHash, randomBytes } from 'node:crypto';

import { z } from 'zod';

import { AgentModel } from '@/models/agent';
import {
  type PipelineFailureInventory,
  PipelineFailureInventoryModel,
} from '@/models/pipelineFailureInventory';
import { reconcileCompletedFailureInventory } from '@/opamp/services/failureInventoryCompleted';
import {
  decodeFailureInventoryResponse,
  encodeFailureInventoryRequest,
  type FailureInventoryRequest,
  type FailureInventoryResponse,
} from '@/opamp/services/failureInventoryProtocol';
import {
  InventoryError,
  type InventoryPageRequest,
  InventoryPageRequestSchema,
} from '@/opamp/services/failureInventoryRequest';
import type {
  LifecycleCustomMessage,
  LifecycleGatewayIdentity,
} from '@/opamp/services/lifecycleReceiptBridgeSupport';
import { isMongoDuplicateKey } from '@/opamp/services/mongoDuplicateKey';

const serialize = (page: PipelineFailureInventory) => ({
  requestId: page.requestId,
  status: page.status,
  idempotencyKey: page.idempotencyKey,
  gatewayId: page.gatewayId,
  incarnation: page.incarnation,
  afterSequence: page.afterSequence,
  afterSink: page.afterSink,
  limit: page.limit,
  actorUserId: page.actorUserId.toString(),
  throughSequence: page.throughSequence,
  capturedAtUnixNano: page.capturedAtUnixNano,
  entries: page.entries,
  cancelledAt: page.cancelledAt,
  cancelReason: page.cancelReason,
  cancelActorUserId: page.cancelActorUserId?.toString(),
});

export async function requestFailureInventory(input: {
  teamId: string;
  pipelineId: string;
  actorUserId: string;
  request: InventoryPageRequest;
}) {
  const request = InventoryPageRequestSchema.parse(input.request);
  const intentDigest = createHash('sha256')
    .update(JSON.stringify({ ...request, actorUserId: input.actorUserId }))
    .digest('hex');
  const selector = {
    team: input.teamId,
    pipeline: input.pipelineId,
    idempotencyKey: request.idempotencyKey,
  };
  const prior = await PipelineFailureInventoryModel.findOne(selector);
  if (prior != null) {
    if (prior.intentDigest !== intentDigest)
      throw new InventoryError(
        'Inventory request conflicts with existing intent',
        'inventory-intent-conflict',
        409,
      );
    return { created: false, page: serialize(prior) };
  }
  const gateway = await AgentModel.findOne({
    team: input.teamId,
    role: 'gateway',
    'labels.gateway-id': request.gatewayId,
    'labels.gateway-incarnation': request.incarnation,
  });
  if (gateway == null)
    throw new InventoryError(
      'Gateway not found for this team',
      'inventory-gateway-not-found',
      404,
    );
  const pending = await PipelineFailureInventoryModel.exists({
    team: input.teamId,
    gatewayId: request.gatewayId,
    incarnation: request.incarnation,
    status: 'intent',
  });
  if (pending != null)
    throw new InventoryError(
      'Another inventory request is pending for this gateway',
      'inventory-request-pending',
      409,
    );
  try {
    const page = await PipelineFailureInventoryModel.create({
      team: input.teamId,
      pipeline: input.pipelineId,
      requestId: randomBytes(32).toString('hex'),
      ...request,
      actorUserId: input.actorUserId,
      intentDigest,
      status: 'intent',
      entries: [],
    });
    return { created: true, page: serialize(page) };
  } catch (error) {
    if (!isMongoDuplicateKey(error)) throw error;
    const raced = await PipelineFailureInventoryModel.findOne(selector);
    if (raced == null || raced.intentDigest !== intentDigest)
      throw new InventoryError(
        'Inventory request conflicts with existing intent',
        'inventory-intent-conflict',
        409,
      );
    return { created: false, page: serialize(raced) };
  }
}

export async function getFailureInventory(
  teamId: string,
  pipelineId: string,
  requestId: string,
) {
  const page = await PipelineFailureInventoryModel.findOne({
    team: teamId,
    pipeline: pipelineId,
    requestId,
  });
  if (page == null)
    throw new InventoryError(
      'Inventory request not found',
      'inventory-not-found',
      404,
    );
  return serialize(page);
}

export async function cancelFailureInventory(input: {
  teamId: string;
  pipelineId: string;
  requestId: string;
  actorUserId: string;
  reason: string;
}) {
  const reason = z.string().trim().min(1).max(512).parse(input.reason);
  const page = await PipelineFailureInventoryModel.findOneAndUpdate(
    {
      team: input.teamId,
      pipeline: input.pipelineId,
      requestId: input.requestId,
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
  if (page != null) return serialize(page);
  const prior = await PipelineFailureInventoryModel.findOne({
    team: input.teamId,
    pipeline: input.pipelineId,
    requestId: input.requestId,
  });
  if (prior == null)
    throw new InventoryError(
      'Inventory request not found',
      'inventory-not-found',
      404,
    );
  if (
    prior.status === 'cancelled' &&
    prior.cancelReason === reason &&
    prior.cancelActorUserId?.toString() === input.actorUserId
  )
    return serialize(prior);
  throw new InventoryError(
    'Inventory request has already changed',
    'inventory-request-changed',
    409,
  );
}

export async function nextFailureInventory(identity: LifecycleGatewayIdentity) {
  const page = await PipelineFailureInventoryModel.findOne({
    team: identity.teamId,
    gatewayId: identity.gatewayId,
    incarnation: identity.incarnation,
    status: 'intent',
  }).sort({ createdAt: 1, _id: 1 });
  if (page == null) return undefined;
  const request: FailureInventoryRequest = {
    requestId: page.requestId,
    teamId: identity.teamId,
    pipelineId: page.pipeline.toString(),
    gatewayId: page.gatewayId,
    incarnation: page.incarnation,
    afterSequence: page.afterSequence,
    afterSink: page.afterSink,
    limit: page.limit,
  };
  return {
    capability: 'io.clicksec.lifecycle.v1' as const,
    type: 'failure-inventory-request' as const,
    data: encodeFailureInventoryRequest(request),
  };
}

export async function acceptFailureInventoryResponse(
  identity: LifecycleGatewayIdentity,
  message: LifecycleCustomMessage,
): Promise<FailureInventoryResponse> {
  if (
    message.capability !== 'io.clicksec.lifecycle.v1' ||
    message.type !== 'failure-inventory-response' ||
    message.data == null
  )
    throw new Error('Unsupported failure inventory response');
  const response = decodeFailureInventoryResponse(Buffer.from(message.data));
  if (
    response.teamId !== identity.teamId ||
    response.gatewayId !== identity.gatewayId ||
    response.incarnation !== identity.incarnation
  )
    throw new Error('Failure inventory transport owner mismatch');
  const page = await PipelineFailureInventoryModel.findOne({
    team: identity.teamId,
    requestId: response.requestId,
  });
  if (
    page == null ||
    page.pipeline.toString() !== response.pipelineId ||
    page.gatewayId !== response.gatewayId ||
    page.incarnation !== response.incarnation ||
    response.entries.length > page.limit
  )
    throw new Error('Failure inventory has no matching durable request');
  let prior = { sequence: page.afterSequence, sink: page.afterSink };
  for (const entry of response.entries) {
    if (
      entry.sequence > response.throughSequence ||
      entry.sequence < prior.sequence ||
      (entry.sequence === prior.sequence && entry.sink <= prior.sink)
    )
      throw new Error('Failure inventory cursor or boundary mismatch');
    prior = { sequence: entry.sequence, sink: entry.sink };
  }
  if (page.status === 'completed') {
    return reconcileCompletedFailureInventory(page, response);
  }
  const updated = await PipelineFailureInventoryModel.updateOne(
    {
      _id: page._id,
      team: identity.teamId,
      status: { $in: ['intent', 'cancelled'] },
    },
    {
      $set: {
        status: 'completed',
        throughSequence: response.throughSequence,
        capturedAtUnixNano: response.capturedAtUnixNano,
        entries: response.entries,
      },
    },
    { runValidators: true },
  );
  if (updated.modifiedCount !== 1) {
    const raced = await PipelineFailureInventoryModel.findOne({
      _id: page._id,
      team: identity.teamId,
    });
    if (raced?.status !== 'completed')
      throw new Error('Failure inventory changed before durable commit');
    return reconcileCompletedFailureInventory(raced, response);
  }
  return response;
}
