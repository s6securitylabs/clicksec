import type mongoose from 'mongoose';

import { replayCapabilities } from '@/lifecycle/adapters/externalReplayDestination';
import type { IPipelineLifecycleOperation } from '@/models/pipelineLifecycleOperation';

/** Older releases could store a "native-snapshot" export. Its record also holds
 * private storage details, so show only what the operator chose. */
function publicHorizon(
  document: mongoose.HydratedDocument<IPipelineLifecycleOperation>,
) {
  const horizon = document.horizon;
  return document.kind === 'export' && horizon.profile === 'native-snapshot'
    ? {
        profile: horizon.profile,
        destinationId: horizon.destinationId,
        table: horizon.table,
        resourceProfile: horizon.resourceProfile,
      }
    : horizon;
}

export const serializeLifecycleOperation = (
  document: mongoose.HydratedDocument<IPipelineLifecycleOperation>,
) => ({
  id: document._id.toString(),
  teamId: document.team.toString(),
  pipelineId: document.pipeline.toString(),
  actor: {
    userId: document.actor.userId.toString(),
    email: document.actor.email,
  },
  reason: document.reason,
  kind: document.kind,
  target: document.target,
  expectedPipelineVersion: document.expectedPipelineVersion,
  idempotencyKey: document.idempotencyKey,
  state: document.state,
  stateVersion: document.stateVersion,
  active: document.active,
  originalDeadline: document.originalDeadline.toISOString(),
  denominator: document.denominator,
  horizon: publicHorizon(document),
  caps: document.caps,
  mutation: document.mutation,
  lease: document.lease,
  cancel: document.cancel,
  commands: document.commands,
  history: document.history.map(entry => ({
    from: entry.from,
    to: entry.to,
    stateVersion: entry.stateVersion,
    at: entry.at.toISOString(),
    actor: {
      userId: entry.actor.userId.toString(),
      email: entry.actor.email,
    },
    reason: entry.reason,
    ...(entry.commandId == null ? {} : { commandId: entry.commandId }),
  })),
  createdAt: document.createdAt.toISOString(),
  updatedAt: document.updatedAt.toISOString(),
  replayCapabilities,
});
