import type { PipelineDeliveryRepair } from '@/models/pipelineDeliveryRepair';

export const serializeRedrive = (repair: PipelineDeliveryRepair) => ({
  commandId: repair.commandId,
  status: repair.status,
  idempotencyKey: repair.idempotencyKey,
  gatewayId: repair.gatewayId,
  incarnation: repair.incarnation,
  sequence: repair.sequence,
  eventId: repair.eventId,
  sink: repair.sink,
  expectedAttempts: repair.expectedAttempts,
  actorUserId: repair.actorUserId.toString(),
  reason: repair.reason,
  refusalCode: repair.refusalCode,
  refusalObservedAtUnixNano: repair.refusalObservedAtUnixNano,
  cancelledAt: repair.cancelledAt,
  cancelReason: repair.cancelReason,
  cancelActorUserId: repair.cancelActorUserId?.toString(),
  priorRetryAfterUnixNano: repair.priorRetryAfterUnixNano,
  durableAtUnixNano: repair.durableAtUnixNano,
});
