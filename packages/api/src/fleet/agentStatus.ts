import type { PersistedRemoteConfigStatus } from '@/models/agent';

export const AGENT_STALE_AFTER_MS = 5 * 60 * 1000;
// Stable health can be delta-only; ReportFullState refreshes this evidence.
// Require proof within the same freshness window as agent contact.
export const HEALTH_PROOF_MAX_AGE_MS = 5 * 60 * 1000;
export const OFFER_CONVERGENCE_GRACE_MS = 2 * 60 * 1000;
/**
 * How long an agent may report an unhealthy Collector after echoing APPLIED
 * before the apply counts as failed. A normal restart reports unhealthy for
 * seconds (StatusStarting/StatusStopping); a refused configuration leaves
 * only the supervisor running, unhealthy for as long as it stays applied.
 */
export const UNHEALTHY_AFTER_APPLY_GRACE_MS = 60 * 1000;

export type AgentDrift = 'in-sync' | 'converging' | 'drifted' | 'unknown';
export type AgentRollout =
  | 'pending'
  | 'offered'
  | 'applying'
  | 'applied'
  | 'failed'
  | 'stale';

export type AgentStatusInput = {
  offeredHash?: string;
  offeredAt?: Date;
  lastSeen: Date;
  remoteConfigStatus?: {
    status?: PersistedRemoteConfigStatus;
    lastRemoteConfigHash?: string;
  };
  effectiveConfigHash?: string;
  /** The supervisor's latest health report, when it has sent one. */
  health?: {
    healthy: boolean;
    unhealthySince?: Date;
    reportedAt?: Date;
    appliedConfigHash?: string;
  };
};

export type AgentHealth = {
  healthy: boolean;
  unhealthySince?: Date;
  reportedAt: Date;
  appliedConfigHash?: string;
};

/**
 * Folds one OpAMP health report into bounded health/config evidence. The
 * supervisor's error text is excluded because it can quote configuration. The
 * unhealthy clock starts at the first unhealthy report and survives later
 * ones, so a long outage is not mistaken for a fresh restart.
 */
export const nextAgentHealth = (
  previous: AgentHealth | undefined,
  report: unknown,
  now: Date,
  appliedConfigHash?: string,
): AgentHealth | undefined => {
  const healthy: unknown =
    report != null && typeof report === 'object'
      ? Reflect.get(report, 'healthy')
      : undefined;
  if (typeof healthy !== 'boolean') return previous;
  if (healthy) {
    return {
      healthy: true,
      reportedAt: now,
      ...(appliedConfigHash != null && /^[0-9a-f]{64}$/.test(appliedConfigHash)
        ? { appliedConfigHash }
        : {}),
    };
  }
  return {
    healthy: false,
    unhealthySince:
      previous?.healthy === false && previous.unhealthySince != null
        ? previous.unhealthySince
        : now,
    reportedAt: now,
  };
};

export type AgentClassification = {
  drift: AgentDrift;
  rollout: AgentRollout;
};

export const isAgentHealthCurrent = (
  agent: Pick<AgentStatusInput, 'health' | 'offeredAt' | 'offeredHash'>,
  now: Date,
  requiredSince: Date,
): boolean => {
  const reportedAt = agent.health?.reportedAt?.getTime();
  const offeredAt = agent.offeredAt?.getTime();
  return (
    agent.offeredHash != null &&
    agent.health?.appliedConfigHash === agent.offeredHash &&
    reportedAt != null &&
    offeredAt != null &&
    Number.isFinite(reportedAt) &&
    Number.isFinite(offeredAt) &&
    reportedAt >= Math.max(requiredSince.getTime(), offeredAt) &&
    reportedAt <= now.getTime() &&
    now.getTime() - reportedAt <= HEALTH_PROOF_MAX_AGE_MS
  );
};

export function classifyAgent(
  agent: AgentStatusInput,
  now: Date,
  healthRequiredSince?: Date,
): AgentClassification {
  const nowMs = now.getTime();
  const lastSeenMs = agent.lastSeen.getTime();
  if (
    !Number.isFinite(nowMs) ||
    !Number.isFinite(lastSeenMs) ||
    nowMs - lastSeenMs > AGENT_STALE_AFTER_MS
  ) {
    return { drift: 'unknown', rollout: 'stale' };
  }

  if (!agent.offeredHash) {
    return { drift: 'unknown', rollout: 'pending' };
  }

  const status = agent.remoteConfigStatus?.status;
  const reportedHash = agent.remoteConfigStatus?.lastRemoteConfigHash;
  if (status === 'FAILED') {
    return { drift: 'drifted', rollout: 'failed' };
  }
  if (!status || !reportedHash) {
    return {
      drift: 'unknown',
      rollout: status === 'APPLYING' ? 'applying' : 'offered',
    };
  }

  const hashesMatch = agent.offeredHash === reportedHash;
  if (status === 'APPLIED' && hashesMatch) {
    // The supervisor echoes APPLIED once it has handed the config over, even
    // if the Collector then refuses it; only its health says it is running.
    const unhealthySinceMs = agent.health?.unhealthySince?.getTime();
    if (agent.health?.healthy === false) {
      return unhealthySinceMs != null &&
        Number.isFinite(unhealthySinceMs) &&
        nowMs -
          Math.max(
            unhealthySinceMs,
            agent.offeredAt?.getTime() ?? unhealthySinceMs,
          ) >
          UNHEALTHY_AFTER_APPLY_GRACE_MS
        ? { drift: 'drifted', rollout: 'failed' }
        : { drift: 'converging', rollout: 'applying' };
    }
    if (
      healthRequiredSince != null &&
      !isAgentHealthCurrent(agent, now, healthRequiredSince)
    ) {
      return { drift: 'unknown', rollout: 'applying' };
    }
    return { drift: 'in-sync', rollout: 'applied' };
  }
  if (status === 'APPLYING') {
    return { drift: 'converging', rollout: 'applying' };
  }
  if (hashesMatch) {
    return { drift: 'converging', rollout: 'offered' };
  }

  const offeredAtMs = agent.offeredAt?.getTime();
  const withinGrace =
    offeredAtMs != null &&
    Number.isFinite(offeredAtMs) &&
    nowMs - offeredAtMs <= OFFER_CONVERGENCE_GRACE_MS;
  return {
    drift: withinGrace ? 'converging' : 'drifted',
    rollout: 'offered',
  };
}
