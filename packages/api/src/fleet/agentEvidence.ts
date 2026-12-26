import {
  type AgentClassification,
  classifyAgent,
  isAgentHealthCurrent,
} from '@/fleet/agentStatus';
import type { IAgent } from '@/models/agent';
import { decodeAgentCapabilities } from '@/opamp/utils/agentTelemetry';

type AgentHealthProof =
  | 'current'
  | 'unhealthy'
  | 'unsupported'
  | 'missing'
  | 'unbound'
  | 'expired';

/** Inventory describes the durable assignment, not only a previously applied offer. */
export const classifyInventoryAgent = (
  agent: IAgent,
  now: Date,
): AgentClassification => {
  const classification = classifyAgent(agent, now, agent.offeredAt ?? now);
  if (classification.rollout === 'stale' || classification.rollout === 'failed')
    return classification;
  if (
    (agent.desiredConfigVersion != null &&
      agent.desiredConfigVersion !== agent.configVersion) ||
    (agent.desiredRolloutId != null &&
      agent.desiredRolloutId !== agent.offeredRolloutId)
  )
    return { drift: 'converging', rollout: 'pending' };
  return classification;
};

const getAgentHealthProof = (agent: IAgent, now: Date): AgentHealthProof => {
  if (agent.health?.healthy === false) return 'unhealthy';
  if (isAgentHealthCurrent(agent, now, agent.offeredAt ?? now))
    return 'current';
  const capabilities = decodeAgentCapabilities(agent.capabilities);
  if (
    !capabilities.includes('ReportsHealth') ||
    !capabilities.includes('ReportsRemoteConfig')
  )
    return 'unsupported';
  if (agent.health == null) return 'missing';
  if (
    agent.offeredHash == null ||
    agent.health.appliedConfigHash !== agent.offeredHash
  )
    return 'unbound';
  return 'expired';
};

export type AgentListItem = {
  instanceUid: string;
  role: 'edge' | 'gateway';
  labels: Record<string, string>;
  lastSeen: string;
  freshness: 'fresh' | 'stale';
  remoteConfigStatus?: {
    status: 'UNSET' | 'APPLIED' | 'APPLYING' | 'FAILED';
    errorMessage?: string;
  };
  offeredHash?: string;
  reportedHash?: string;
  configVersion?: number;
  desiredConfigVersion?: number;
  healthProof: AgentHealthProof;
  health?: { healthy: boolean; reportedAt: string; unhealthySince?: string };
  offeredAt?: string;
  drift: 'in-sync' | 'converging' | 'drifted' | 'unknown';
  rollout: 'pending' | 'offered' | 'applying' | 'applied' | 'failed' | 'stale';
  sequenceNum: number;
  componentInventoryHash?: string;
  hasComponentInventory: boolean;
  lastPipelineRefusal?: {
    reason:
      | 'inventory_unknown'
      | 'inventory_stale'
      | 'missing_components'
      | 'oversized_report';
    at: string;
  };
};

/** Public projection excludes raw configuration, internal enrollment IDs and request claims. */
export const projectFleetAgent = (agent: IAgent, now: Date): AgentListItem => {
  const classification = classifyInventoryAgent(agent, now);
  return {
    instanceUid: agent.instanceUid,
    role: agent.role,
    labels: agent.labels ? Object.fromEntries(agent.labels.entries()) : {},
    lastSeen: agent.lastSeen.toISOString(),
    freshness: classification.rollout === 'stale' ? 'stale' : 'fresh',
    ...(agent.remoteConfigStatus?.status
      ? {
          remoteConfigStatus: {
            status: agent.remoteConfigStatus.status,
            ...(agent.remoteConfigStatus.errorMessage
              ? { errorMessage: agent.remoteConfigStatus.errorMessage }
              : {}),
          },
        }
      : {}),
    ...(agent.offeredHash ? { offeredHash: agent.offeredHash } : {}),
    ...(agent.remoteConfigStatus?.lastRemoteConfigHash
      ? {
          reportedHash: agent.remoteConfigStatus.lastRemoteConfigHash,
        }
      : {}),
    ...(agent.configVersion != null
      ? { configVersion: agent.configVersion }
      : {}),
    ...(agent.offeredAt ? { offeredAt: agent.offeredAt.toISOString() } : {}),
    ...(agent.desiredConfigVersion != null
      ? { desiredConfigVersion: agent.desiredConfigVersion }
      : {}),
    ...(agent.health != null
      ? {
          health: {
            healthy: agent.health.healthy,
            reportedAt: agent.health.reportedAt.toISOString(),
            ...(agent.health.unhealthySince != null
              ? { unhealthySince: agent.health.unhealthySince.toISOString() }
              : {}),
          },
        }
      : {}),
    healthProof: getAgentHealthProof(agent, now),
    ...classification,
    sequenceNum: agent.sequenceNum,
    ...(agent.componentInventory
      ? { componentInventoryHash: agent.componentInventory.hash }
      : {}),
    hasComponentInventory: agent.componentInventory != null,
    ...(agent.lastPipelineRefusal
      ? {
          lastPipelineRefusal: {
            reason: agent.lastPipelineRefusal.reason,
            at: agent.lastPipelineRefusal.at.toISOString(),
          },
        }
      : {}),
  };
};
