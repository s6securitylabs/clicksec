import type { ReplayEvent } from '@/lifecycle/replayCoordinator';

export const replayCapabilityForDestination = (kind: string) =>
  kind === 'kafka'
    ? {
        status: 'observed' as const,
        semantics: 'at-least-once-duplicates-visible' as const,
      }
    : { status: 'unknown' as const, semantics: 'not-proven' as const };

export const replayCapabilities = {
  clickhouse: {
    status: 'observed' as const,
    semantics: 'exact-id-logical-at-least-once-delivery' as const,
  },
  kafka: replayCapabilityForDestination('kafka'),
  other: replayCapabilityForDestination('other'),
};

/**
 * What the destination durably holds under one command identity. `complete`
 * is true only when the whole topic was scanned to its observed end offsets;
 * a timed-out or truncated scan is inconclusive and must never be read as a
 * partial delivery.
 */
export type ExternalReplayObservation = Readonly<{
  eventIds: readonly string[];
  complete: boolean;
}>;

export type ExternalReplayReconciliation = Readonly<{
  status: 'matched' | 'partial' | 'unknown';
  accepted: number;
  rejected: number;
}>;

const UNKNOWN: ExternalReplayReconciliation = {
  status: 'unknown',
  accepted: 0,
  rejected: 0,
};

/**
 * Reconcile the exact expected event-ID set against what the destination
 * holds. Duplicate copies of one event never stand in for a missing event, a
 * foreign identity under the command key is a mismatch, and an incomplete scan
 * stays unknown.
 */
export const reconcileExternalObservation = (
  expectedIds: readonly string[],
  observation: ExternalReplayObservation,
): ExternalReplayReconciliation => {
  if (!observation.complete) return UNKNOWN;
  const expected = new Set(expectedIds);
  const observed = new Set(observation.eventIds);
  for (const eventId of observed) {
    if (!expected.has(eventId)) return UNKNOWN;
  }
  const accepted = [...expected].filter(eventId =>
    observed.has(eventId),
  ).length;
  if (accepted === expected.size) {
    return { status: 'matched', accepted, rejected: 0 };
  }
  return { status: 'partial', accepted, rejected: expected.size - accepted };
};

export class ExternalReplayDestination {
  constructor(
    private readonly client: {
      topic: string;
      publish(commandId: string, events: ReplayEvent[]): Promise<void>;
      lookupEvents(commandId: string): Promise<ExternalReplayObservation>;
    },
  ) {
    if (!client.topic.startsWith('clicksec.replay.')) {
      throw new Error(
        'External replay target is not the admitted dedicated topic',
      );
    }
  }

  async deliver(commandId: string, events: ReplayEvent[]) {
    await this.client.publish(commandId, events);
    return {
      status: 'found' as const,
      remoteIdentity: `${this.client.topic}:${commandId}`,
    };
  }

  async lookup(commandId: string) {
    const observation = await this.client.lookupEvents(commandId);
    if (!observation.complete) return { status: 'unknown' } as const;
    const distinct = new Set(observation.eventIds).size;
    return distinct > 0
      ? ({
          status: 'found' as const,
          remoteIdentity: `${this.client.topic}:${commandId}:${distinct}`,
        } as const)
      : ({ status: 'unknown' } as const);
  }

  async reconcile(input: { commandId: string; eventIds: string[] }) {
    return reconcileExternalObservation(
      input.eventIds,
      await this.client.lookupEvents(input.commandId),
    );
  }
}
