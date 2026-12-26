import { createHash, randomBytes } from 'node:crypto';

import {
  parseReplayHorizon,
  parseReplayReceipt,
  type ReplayHorizon,
  type ReplayReceipt,
} from '@/lifecycle/replayContract';

export type ReplayEvent = {
  teamId: string;
  pipelineId: string;
  eventId: string;
  eventIdVersion: string;
  bytes: number;
  payload?: Readonly<Record<string, unknown>>;
};

type ReplayCommand = {
  commandId: string;
  receiptNonce?: string;
  status: 'intent' | 'issued' | 'ambiguous' | 'receipted';
  receipt?: ReplayReceipt;
};

type DestinationResult =
  | { status: 'found'; remoteIdentity: string }
  | { status: 'unknown' | 'mismatch' };

export type ReplayCoordinatorDependencies = {
  close?: () => Promise<void>;
  beforeDeliver?: () => Promise<void>;
  lock: {
    acquire(input: {
      owner: ReplayHorizon['owner'];
      destinationId: string;
      horizonDigest: string;
    }): Promise<'acquired' | 'rejected' | 'coalesced'>;
  };
  source: {
    read(horizon: ReplayHorizon, chunkIndex: number): Promise<ReplayEvent[]>;
  };
  commands: {
    find(commandId: string): Promise<ReplayCommand | undefined>;
    persistIntent(input: {
      commandId: string;
      operationId: string;
      horizonDigest: string;
      chunkIndex: number;
      parameterDigest: string;
      receiptNonce: string;
    }): Promise<void>;
    markIssued(commandId: string): Promise<void>;
    markAmbiguous(commandId: string): Promise<void>;
    persistReceipt(receipt: ReplayReceipt): Promise<void>;
  };
  destination: {
    deliver(
      commandId: string,
      events: ReplayEvent[],
      receiptNonce: string,
    ): Promise<DestinationResult>;
    lookup(commandId: string, receiptNonce: string): Promise<DestinationResult>;
    reconcile(input: {
      commandId: string;
      eventIds: string[];
      receiptNonce: string;
    }): Promise<{
      status: 'matched' | 'partial' | 'unknown';
      accepted: number;
      rejected: number;
    }>;
  };
};

export class ReplayCoordinationError extends Error {
  constructor(
    message: string,
    readonly reason:
      | 'replay-operation-state-conflict'
      | 'replay-owner-mismatch'
      | 'replay-identity-mismatch'
      | 'replay-reconciliation-required',
  ) {
    super(message);
  }
}

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const validateEvents = (events: ReplayEvent[], horizon: ReplayHorizon) => {
  if (
    events.length !== horizon.identity.count ||
    events.length > 10_000 ||
    events.reduce((sum, event) => sum + event.bytes, 0) > 32 * 1024 * 1024 ||
    events.some(
      event =>
        event.teamId !== horizon.owner.teamId ||
        event.pipelineId !== horizon.owner.pipelineId ||
        event.eventIdVersion !== horizon.identity.version ||
        !/^[a-f0-9]{64}$/.test(event.eventId),
    )
  ) {
    throw new ReplayCoordinationError(
      'Replay event identity or owner does not match the bounded horizon',
      'replay-identity-mismatch',
    );
  }
  const identityHash = createHash('sha256')
    .update(
      events
        .map(event => event.eventId)
        .sort()
        .join('\0'),
    )
    .digest('hex');
  if (identityHash !== horizon.identity.hash) {
    throw new ReplayCoordinationError(
      'Replay event set does not match the recorded identity hash',
      'replay-identity-mismatch',
    );
  }
};

const reconcileDestination = async (
  dependencies: ReplayCoordinatorDependencies,
  commandId: string,
  receiptNonce: string,
  events: ReplayEvent[],
) => {
  const final = await dependencies.destination.reconcile({
    commandId,
    receiptNonce,
    eventIds: events.map(event => event.eventId),
  });
  if (
    final.status !== 'matched' ||
    final.accepted !== events.length ||
    final.rejected !== 0
  ) {
    throw new ReplayCoordinationError(
      'Final replay destination reconciliation did not match',
      'replay-reconciliation-required',
    );
  }
  return final;
};

export const coordinateReplayChunk = async (input: {
  operationId: string;
  state: string;
  authenticatedTeamId: string;
  horizon: ReplayHorizon;
  chunkIndex: number;
  dependencies: ReplayCoordinatorDependencies;
}) => {
  if (input.state !== 'replaying') {
    throw new ReplayCoordinationError(
      'Only the owning lifecycle operation can schedule replay',
      'replay-operation-state-conflict',
    );
  }
  if (input.authenticatedTeamId !== input.horizon.owner.teamId) {
    throw new ReplayCoordinationError(
      'Replay owner does not match authenticated team',
      'replay-owner-mismatch',
    );
  }
  const horizon = parseReplayHorizon(
    input.horizon,
    input.authenticatedTeamId,
    input.horizon.owner.pipelineId,
  );
  const horizonDigest = digest(horizon);
  const lock = await input.dependencies.lock.acquire({
    owner: horizon.owner,
    destinationId: horizon.destination.destinationId,
    horizonDigest,
  });
  if (lock !== 'acquired') return { state: lock };

  const events = await input.dependencies.source.read(
    horizon,
    input.chunkIndex,
  );
  validateEvents(events, horizon);
  const parameterDigest = digest({
    horizonDigest,
    chunkIndex: input.chunkIndex,
    eventIds: events.map(event => event.eventId),
  });
  const commandId = digest({
    operationId: input.operationId,
    horizonDigest,
    chunkIndex: input.chunkIndex,
    destinationId: horizon.destination.destinationId,
  });
  const existing = await input.dependencies.commands.find(commandId);
  if (existing != null && existing.commandId !== commandId) {
    throw new ReplayCoordinationError(
      'Replay command identity does not match the bounded operation',
      'replay-reconciliation-required',
    );
  }
  if (existing?.status === 'receipted') {
    const receipt = parseReplayReceipt(existing.receipt);
    if (
      receipt.commandId !== commandId ||
      receipt.horizonDigest !== horizonDigest ||
      receipt.destinationId !== horizon.destination.destinationId ||
      receipt.identity.version !== horizon.identity.version ||
      receipt.identity.hash !== horizon.identity.hash ||
      receipt.identity.count !== horizon.identity.count ||
      receipt.finalReconciliation !== 'matched'
    ) {
      throw new ReplayCoordinationError(
        'Durable replay receipt does not match the bounded operation',
        'replay-reconciliation-required',
      );
    }
    return { state: 'complete' as const, receipt };
  }
  // Older unreceipted commands had predictable row markers. They cannot be
  // safely looked up or reissued under a newly generated proof after issue.
  if (existing != null && !/^[a-f0-9]{64}$/.test(existing.receiptNonce ?? '')) {
    throw new ReplayCoordinationError(
      'Replay command has no durable receipt nonce',
      'replay-reconciliation-required',
    );
  }
  const receiptNonce =
    existing?.receiptNonce ?? randomBytes(32).toString('hex');
  let destinationResult: DestinationResult;
  if (existing?.status === 'issued' || existing?.status === 'ambiguous') {
    destinationResult = await input.dependencies.destination.lookup(
      existing.commandId,
      receiptNonce,
    );
  } else {
    if (existing == null) {
      await input.dependencies.commands.persistIntent({
        commandId,
        operationId: input.operationId,
        horizonDigest,
        chunkIndex: input.chunkIndex,
        parameterDigest,
        receiptNonce,
      });
    }
    await input.dependencies.beforeDeliver?.();
    await input.dependencies.commands.markIssued(commandId);
    try {
      destinationResult = await input.dependencies.destination.deliver(
        commandId,
        events,
        receiptNonce,
      );
    } catch {
      await input.dependencies.commands.markAmbiguous(commandId);
      return { state: 'recovering' as const };
    }
  }
  if (destinationResult.status !== 'found') {
    throw new ReplayCoordinationError(
      'Replay destination result is unknown or mismatched',
      'replay-reconciliation-required',
    );
  }

  const replayed = horizon.profile === 'small-restore' ? 0 : events.length;
  const restored = horizon.profile === 'small-restore' ? events.length : 0;
  const receipt = parseReplayReceipt({
    commandId,
    horizonDigest,
    destinationId: horizon.destination.destinationId,
    identity: horizon.identity,
    accepted: events.length,
    replayed,
    restored,
    rejected: 0,
    finalReconciliation: 'matched',
  });
  await reconcileDestination(
    input.dependencies,
    commandId,
    receiptNonce,
    events,
  );
  await input.dependencies.commands.persistReceipt(receipt);
  return { state: 'complete' as const, receipt };
};
