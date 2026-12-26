import type { FleetHealthProof, FleetSummary } from './types';

export type CursorHistory = {
  current: string | null;
  previous: Array<string | null>;
};

export const createCursorHistory = (): CursorHistory => ({
  current: null,
  previous: [],
});

export const moveCursorForward = (
  history: CursorHistory,
  nextCursor: string,
): CursorHistory => ({
  current: nextCursor,
  previous: [...history.previous, history.current],
});

export const moveCursorBack = (history: CursorHistory): CursorHistory => ({
  current: history.previous.at(-1) ?? null,
  previous: history.previous.slice(0, -1),
});

export const fleetDeliveryLagLabel =
  'Exact event latency is not measured; sampled backlog age is available in Fleet Health' as const;
export const fleetTopologyLabel = 'Configured, not measured' as const;
export const fleetOcsfOption = {
  value: 'ocsf',
  label: 'OCSF',
  disabled: true,
  reason:
    'Not available — OCSF classes come from security parsing of event content, not the source kind',
} as const;

export const getFleetHealthTruth = (summary: FleetSummary) => {
  // Separate drift and rollout distributions do not reveal their per-agent
  // intersection. Only the server's all-healthy aggregate proves an exact
  // healthy-targeted count; degraded/unknown summaries must not guess.
  const healthyTargeted =
    summary.status === 'healthy' ? summary.totalAgents : null;
  return {
    total: summary.totalAgents,
    healthyTargeted,
    driftedOrUnknown:
      summary.drift.drifted + summary.drift.unknown + summary.drift.converging,
    stale: summary.freshness.stale,
    failed: summary.rollout.failed,
    healthy:
      summary.status === 'healthy' &&
      summary.totalAgents > 0 &&
      healthyTargeted === summary.totalAgents &&
      summary.freshness.stale === 0 &&
      summary.rollout.failed === 0,
  };
};

export const fleetHealthProofLabel = (
  proof: FleetHealthProof | undefined,
): string => {
  switch (proof) {
    case 'current':
      return 'Verified for offered config';
    case 'unhealthy':
      return 'Collector unhealthy';
    case 'unsupported':
      return 'Agent cannot report receipt-bound health';
    case 'missing':
      return 'Health not reported';
    case 'unbound':
      return 'Not bound to offered config';
    case 'expired':
      return 'Health proof expired';
    default:
      return 'Health proof unavailable';
  }
};
