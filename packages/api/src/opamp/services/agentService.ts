import { trace } from '@opentelemetry/api';
import { createHash } from 'crypto';
import mongoose from 'mongoose';

import { nextAgentHealth } from '@/fleet/agentStatus';
import {
  Agent,
  AgentEnrollmentIdentity,
  EffectiveConfig,
} from '@/opamp/models/agent';
import * as agentStore from '@/opamp/services/agentStore';
import {
  remoteConfigStatusName,
  toSafeNumber,
} from '@/opamp/utils/agentTelemetry';
import { getCounter } from '@/utils/instrumentation';
import logger from '@/utils/logger';

// Tracks whether a status report came from an agent we had not seen before
// (`new`) or an existing one (`updated`). Low-cardinality enum, safe as a
// metric attribute (see agent_docs/observability.md).
const agentStatusCounter = getCounter('hyperdx.opamp.agent_status_reports', {
  description:
    'Count of processed OpAMP agent status reports, labeled by status (new, updated).',
});
// Whether the config we previously pushed actually applied on the agent. Only
// bumped on a genuine status *transition* (not every heartbeat), so it counts
// apply outcomes rather than report volume. The `status` label is mapped
// through a fixed allowlist (see remoteConfigStatusName), keeping it bounded
// even though the value is agent-supplied on an unauthenticated endpoint.
const opampConfigApplicationsCounter = getCounter(
  'hyperdx.opamp.remote_config_applications',
  {
    description:
      'Count of OpAMP remote config apply status transitions reported by agents, labeled by the new status (UNSET, APPLIED, APPLYING, FAILED, unknown).',
  },
);

export class AgentService {
  /**
   * Process an agent status report
   */
  public async processAgentStatus(
    agentToServer: any,
    identity: AgentEnrollmentIdentity,
  ): Promise<Agent> {
    try {
      // Extract necessary fields from the message
      const {
        instanceUid,
        sequenceNum,
        agentDescription,
        capabilities,
        effectiveConfig,
        remoteConfigStatus,
        health,
      } = agentToServer;

      // Get the existing agent or create a new one
      let agent = await agentStore.findByInstanceUidForTeam(
        instanceUid,
        identity.teamId,
      );
      const isNewAgent = !agent;
      const previousSequenceNum = agent?.sequenceNum;
      const previousRemoteConfigStatus = agent?.remoteConfigStatus?.status;

      const effectiveConfigSummary =
        this.summarizeEffectiveConfig(effectiveConfig);
      const safeSequenceNum = toSafeNumber(sequenceNum) ?? 0;
      const safeCapabilities = toSafeNumber(capabilities) ?? 0;

      if (!agent) {
        // New agent, create a new record
        agent = {
          instanceUid,
          team: identity.teamId,
          role: identity.role,
          labels: identity.labels,
          sequenceNum: safeSequenceNum,
          agentDescription,
          capabilities: safeCapabilities,
          ...effectiveConfigSummary,
          remoteConfigStatus,
          lastSeen: new Date(),
        };
      } else {
        // Existing agent, update its record
        agent = {
          ...agent,
          sequenceNum: safeSequenceNum,
          lastSeen: new Date(),
        };

        // Update optional fields if they exist in the message
        if (agentDescription) {
          agent.agentDescription = agentDescription;
        }

        if (capabilities != null) {
          agent.capabilities = safeCapabilities;
        }

        if (effectiveConfig) {
          Object.assign(agent, effectiveConfigSummary);
        }

        if (remoteConfigStatus) {
          agent.remoteConfigStatus = remoteConfigStatus;
        }
      }

      // Bind positive proof to an APPLIED hash from this exact report. A
      // delayed health-only message cannot certify a newer configuration.
      // Delta-only reports can be refreshed via OpAMP ReportFullState.
      const appliedHealthHash =
        remoteConfigStatusName(remoteConfigStatus?.status) === 'APPLIED' &&
        Buffer.isBuffer(remoteConfigStatus?.lastRemoteConfigHash)
          ? remoteConfigStatus.lastRemoteConfigHash.toString('hex')
          : undefined;
      const nextHealth = nextAgentHealth(
        agent.health,
        health,
        new Date(),
        appliedHealthHash,
      );
      if (nextHealth) agent.health = nextHealth;

      // Update the agent in the store
      agent = await agentStore.upsertFromStatusReport(agent, identity);

      agentStatusCounter.add(1, { status: isNewAgent ? 'new' : 'updated' });
      // Surface new-vs-existing on the active handler span too, so a single
      // trace shows whether this was a first-contact report.
      const activeSpan = trace.getActiveSpan();
      activeSpan?.setAttribute('opamp.agent.is_new', isNewAgent);
      // Sequence numbers increment by 1 per message; a gap != 1 flags a missed
      // report or an agent restart.
      if (!isNewAgent) {
        const prev = toSafeNumber(previousSequenceNum);
        const curr = safeSequenceNum;
        if (prev != null && curr != null) {
          activeSpan?.setAttribute('opamp.agent.sequence_gap', curr - prev);
        }
      }

      // Count a remote-config apply outcome only when the reported status
      // actually changed, so persistent heartbeats don't inflate the metric.
      const currentStatus = remoteConfigStatusName(
        agent.remoteConfigStatus?.status,
      );
      const priorStatus = remoteConfigStatusName(previousRemoteConfigStatus);
      if (currentStatus && currentStatus !== priorStatus) {
        opampConfigApplicationsCounter.add(1, { status: currentStatus });
      }

      return agent;
    } catch (error) {
      if (!(error instanceof agentStore.AgentTeamMismatchError)) {
        if (error instanceof mongoose.Error.ValidationError) {
          logger.error(
            {
              errorName: error.name,
              validationPaths: Object.keys(error.errors).sort(),
            },
            'Error processing agent status',
          );
        } else {
          logger.error({ err: error }, 'Error processing agent status');
        }
      }
      throw error;
    }
  }

  /**
   * Check if an agent accepts remote configuration
   */
  public agentAcceptsRemoteConfig(agent: Pick<Agent, 'capabilities'>): boolean {
    // Check if the agent has the AcceptsRemoteConfig capability bit set
    // AcceptsRemoteConfig = 0x00000002
    return (agent.capabilities & 0x00000002) !== 0;
  }

  /**
   * Get an agent by its instance UID
   */
  public getAgentForTeam(
    instanceUid: Buffer,
    teamId: string,
  ): Promise<Agent | undefined> {
    return agentStore.findByInstanceUidForTeam(instanceUid, teamId);
  }

  public findAllForTeam(teamId: string): Promise<Agent[]> {
    return agentStore.findAllForTeam(teamId);
  }

  private summarizeEffectiveConfig(
    effectiveConfig: EffectiveConfig | undefined,
  ): Pick<Agent, 'effectiveConfigHash' | 'effectiveConfigSizeBytes'> {
    const configMap = effectiveConfig?.configMap?.configMap;
    if (!configMap) return {};

    const hash = createHash('sha256');
    let size = 0;
    const entries = Object.entries(configMap).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    for (const [filename, entry] of entries) {
      const body = entry?.body;
      if (!body) continue;
      const bodyBytes = Buffer.from(body);
      hash.update(filename);
      hash.update(bodyBytes);
      size += bodyBytes.length;
    }
    return {
      effectiveConfigHash: hash.digest(),
      effectiveConfigSizeBytes: size,
    };
  }
}

// Create a singleton instance of the agent service
export const agentService = new AgentService();
