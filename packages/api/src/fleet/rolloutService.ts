import mongoose from 'mongoose';

import { type AgentRollout, classifyAgent } from '@/fleet/agentStatus';
import {
  type ActiveRollout,
  type FleetConfigContent,
  type ImageIntent,
  type RolloutSelector,
  RolloutSelectorSchema,
} from '@/fleet/fleetConfigSchema';
import {
  assertFleetTransactionsReady,
  getOrCreateFleetConfig,
} from '@/fleet/fleetConfigService';
import { persistRolloutAssignments } from '@/fleet/rolloutAssignments';
import {
  type EnrollmentIdentity,
  isRolloutMember,
  type RolloutMember,
  sameRolloutSelector,
} from '@/fleet/rolloutMembership';
import { reconcileHealthyRollout } from '@/fleet/rolloutReconciliation';
import {
  getReportedServiceVersion,
  projectAgentUpgrade,
} from '@/fleet/upgradeProjection';
import { AgentModel, type IAgent } from '@/models/agent';
import { FleetConfigModel, type FleetRollout } from '@/models/fleetConfig';
import type { VersionHistoryActor } from '@/models/versionHistory';
import { assertSupportedFleetContent } from '@/services/supportedFleetConfig';
import { teamIdOf } from '@/storage/core';
import { getVersion } from '@/storage/versions';
import { BaseError, StatusCode } from '@/utils/errors';
import {
  getCounter,
  setBusinessContext,
  withSpan,
} from '@/utils/instrumentation';

type RolloutAgent = Pick<
  IAgent,
  | 'instanceUid'
  | 'role'
  | 'labels'
  | 'configVersion'
  | 'desiredRolloutId'
  | 'offeredRolloutId'
  | 'offeredHash'
  | 'offeredAt'
  | 'remoteConfigStatus'
  | 'lastSeen'
  | 'effectiveConfigHash'
  | 'agentDescription'
  | 'createdAt'
  | 'health'
> &
  Omit<EnrollmentIdentity, 'instanceUid'>;

type DeliveryRollout = Pick<
  ActiveRollout | FleetRollout,
  'id' | 'selector' | 'fromVersion' | 'toVersion' | 'at' | 'members'
>;
type SelectorAgent = {
  role: IAgent['role'];
  labels?: IAgent['labels'] | Record<string, string>;
};

export type RolloutAggregate = 'healthy' | 'partial' | 'degraded' | 'failed';
type RolloutStatusAgent = {
  instanceUid: string;
  lastSeen?: Date;
  status: AgentRollout;
  reason?: 'member-missing';
  upgrade?: ReturnType<typeof projectAgentUpgrade>;
};

const MAX_STATUS_AGENTS = 100;

class RolloutRequestError extends BaseError {
  constructor(name: string, statusCode: StatusCode, description: string) {
    super(name, statusCode, true, description);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const rolloutOperationsCounter = getCounter('hyperdx.fleet.rollouts', {
  description:
    'Count of fleet rollout operations, labeled by bounded operation and outcome.',
});

const selectorLabels = (
  labels: RolloutAgent['labels'] | Record<string, string> | undefined,
): Record<string, string> => {
  if (labels == null) return {};
  return labels instanceof Map ? Object.fromEntries(labels.entries()) : labels;
};

const emptyRolloutCounts = (): Record<AgentRollout, number> => ({
  pending: 0,
  offered: 0,
  applying: 0,
  applied: 0,
  failed: 0,
  stale: 0,
});

const incrementRolloutCount = (
  counts: Record<AgentRollout, number>,
  status: AgentRollout,
) => {
  if (status === 'pending') counts.pending += 1;
  else if (status === 'offered') counts.offered += 1;
  else if (status === 'applying') counts.applying += 1;
  else if (status === 'applied') counts.applied += 1;
  else if (status === 'failed') counts.failed += 1;
  else counts.stale += 1;
};

export const matchesRolloutSelector = (
  agent: SelectorAgent,
  selector: RolloutSelector,
): boolean => {
  if (selector.role != null && agent.role !== selector.role) return false;
  const persistedLabels = new Map(Object.entries(selectorLabels(agent.labels)));
  return Object.entries(selector.labels ?? {}).every(([key, value]) => {
    return persistedLabels.get(key) === value;
  });
};

// A new non-member has no assignment; the rollout origin may be unproven.
export const getRolloutDeliveryVersion = (
  agent: SelectorAgent &
    EnrollmentIdentity & {
      configVersion?: number;
      desiredConfigVersion?: number;
    },
  rollout: DeliveryRollout,
  lastKnownGoodVersion: number,
): number =>
  rollout.members == null
    ? (agent.desiredConfigVersion ??
      agent.configVersion ??
      lastKnownGoodVersion)
    : isRolloutMember(agent, rollout.members)
      ? rollout.toVersion
      : (agent.desiredConfigVersion ??
        agent.configVersion ??
        lastKnownGoodVersion);

const rolloutStatus = (
  agent: RolloutAgent,
  rollout: DeliveryRollout,
  now: Date,
): AgentRollout => {
  const classification = classifyAgent(agent, now, rollout.at).rollout;
  if (classification === 'stale') return 'stale';
  return agent.configVersion === rollout.toVersion &&
    agent.desiredRolloutId === rollout.id &&
    agent.offeredRolloutId === rollout.id
    ? classification
    : 'pending';
};

export const summarizeRollout = (
  agents: RolloutAgent[],
  rollout: DeliveryRollout,
  now: Date,
  imageIntent?: ImageIntent,
) => {
  const counts = emptyRolloutCounts();
  if (rollout.members == null) {
    return {
      aggregate: 'degraded' as const,
      counts,
      totalTargets: 0,
      agents: [],
      truncated: false,
      blockedReason: 'membership-not-frozen' as const,
    };
  }
  if (rollout.id == null) {
    return {
      aggregate: 'degraded' as const,
      counts,
      totalTargets: rollout.members.length,
      agents: [],
      truncated: false,
      blockedReason: 'generation-not-frozen' as const,
    };
  }
  const byEnrollment = new Map<string, RolloutAgent>();
  for (const agent of agents) {
    const id = agent.enrollmentId ?? agent._id?.toString();
    if (id != null) byEnrollment.set(id, agent);
  }
  const targets = rollout.members.map(member => {
    const agent = byEnrollment.get(member.enrollmentId);
    return {
      member,
      agent:
        agent != null && isRolloutMember(agent, [member]) ? agent : undefined,
    };
  });
  const derivedAgents = targets.map<RolloutStatusAgent>(({ member, agent }) => {
    if (agent == null) {
      incrementRolloutCount(counts, 'stale');
      return {
        instanceUid: member.instanceUid,
        status: 'stale' as const,
        reason: 'member-missing' as const,
      };
    }
    const status = rolloutStatus(agent, rollout, now);
    incrementRolloutCount(counts, status);
    const upgrade =
      imageIntent == null
        ? undefined
        : projectAgentUpgrade(
            agent,
            {
              targeted: true,
              rolloutStartedAt: rollout.at,
              toVersion: rollout.toVersion,
              imageIntent,
            },
            now,
          );
    return {
      instanceUid: agent.instanceUid,
      lastSeen: agent.lastSeen,
      status,
      ...(upgrade != null ? { upgrade } : {}),
    };
  });
  const upgradeFailed = derivedAgents.some(
    agent => agent.upgrade?.state === 'failed',
  );
  const upgradeDegraded = derivedAgents.some(agent =>
    ['stale', 'wrong-version', 'unexpected-instance'].includes(
      agent.upgrade?.state ?? '',
    ),
  );
  const everyTargetUpgraded =
    imageIntent != null &&
    targets.length > 0 &&
    derivedAgents.every(agent => agent.upgrade?.upgraded === true);
  const aggregate: RolloutAggregate =
    counts.failed > 0 || upgradeFailed
      ? 'failed'
      : counts.stale > 0 || upgradeDegraded
        ? 'degraded'
        : (imageIntent == null &&
              targets.length > 0 &&
              counts.applied === targets.length) ||
            everyTargetUpgraded
          ? 'healthy'
          : 'partial';
  return {
    aggregate,
    counts,
    totalTargets: targets.length,
    agents: derivedAgents.slice(0, MAX_STATUS_AGENTS),
    truncated: derivedAgents.length > MAX_STATUS_AGENTS,
  };
};

const versionNotFound = () =>
  new RolloutRequestError(
    'FleetConfigVersionNotFound',
    StatusCode.NOT_FOUND,
    'Fleet configuration version was not found',
  );

export const resolveFleetConfigVersion = async (
  team: string,
  version: number,
): Promise<FleetConfigContent> => {
  const fleetConfig = await FleetConfigModel.findOne({ team });
  if (fleetConfig == null) throw versionNotFound();
  if (fleetConfig.version === version) {
    assertSupportedFleetContent(fleetConfig.content);
    return structuredClone(fleetConfig.content);
  }

  const teamId = teamIdOf(team);
  const record = {
    kind: 'fleet-config',
    id: fleetConfig._id.toString(),
  } as const;
  const exact = await getVersion(teamId, record, version);
  if (exact != null) {
    assertSupportedFleetContent(exact.after);
    return structuredClone(exact.after);
  }

  if (version === 1) {
    const first = await getVersion(teamId, record, 2);
    if (first != null) {
      assertSupportedFleetContent(first.before);
      return structuredClone(first.before);
    }
  }
  throw versionNotFound();
};

const parseSelector = (selector: unknown): RolloutSelector => {
  const result = RolloutSelectorSchema.safeParse(selector);
  if (!result.success) {
    throw new RolloutRequestError(
      'InvalidRolloutSelector',
      StatusCode.BAD_REQUEST,
      'Rollout selector failed validation',
    );
  }
  return result.data;
};

const snapshotTargets = async (
  team: string,
  selector: RolloutSelector,
  session: mongoose.ClientSession,
  toVersion: number,
  defaultVersion: number,
) => {
  const members: RolloutMember[] = [];
  const seen = new Set<string>();
  let needsVersionChange = false;
  let scanned = 0;
  for await (const agent of AgentModel.find({ team })
    .session(session)
    .sort({ _id: 1 })
    .cursor()) {
    if (++scanned > 100_000)
      throw new RolloutRequestError(
        'FleetRolloutScanTooLarge',
        StatusCode.BAD_REQUEST,
        'Fleet rollout exceeds 100000 enrolled agents to scan',
      );
    const enrollmentId = agent._id.toString();
    if (matchesRolloutSelector(agent, selector) && !seen.has(enrollmentId)) {
      seen.add(enrollmentId);
      if (
        (agent.desiredConfigVersion ??
          agent.configVersion ??
          defaultVersion) !== toVersion
      )
        needsVersionChange = true;
      members.push({
        instanceUid: agent.instanceUid,
        enrollmentId,
      });
      if (members.length > 10_000)
        throw new RolloutRequestError(
          'FleetRolloutTooLarge',
          StatusCode.BAD_REQUEST,
          'Fleet rollout exceeds 10000 enrolled targets',
        );
    }
  }
  return { members, needsVersionChange };
};

export const previewRollout = async ({
  team,
  selector: rawSelector,
  toVersion,
}: {
  team: string;
  selector: unknown;
  toVersion: number;
}) => {
  await assertFleetTransactionsReady();
  const selector = parseSelector(rawSelector);
  const content = await resolveFleetConfigVersion(team, toVersion);
  let targetCount = 0;
  const targets: Array<{
    instanceUid: string;
    role: IAgent['role'];
    labels: Record<string, string>;
    reportedServiceVersion: string | null;
    configVersion: number | null;
    lastSeen: Date;
    createdAt: Date;
    rollout: ReturnType<typeof classifyAgent>;
  }> = [];
  const now = new Date();
  for await (const agent of AgentModel.find({ team })
    .sort({ _id: 1 })
    .cursor()) {
    if (!matchesRolloutSelector(agent, selector)) continue;
    targetCount += 1;
    if (targets.length >= MAX_STATUS_AGENTS) continue;
    targets.push({
      instanceUid: agent.instanceUid,
      role: agent.role,
      labels: selectorLabels(agent.labels),
      reportedServiceVersion:
        getReportedServiceVersion(agent.agentDescription) ?? null,
      configVersion: agent.configVersion ?? null,
      lastSeen: agent.lastSeen,
      createdAt: agent.createdAt,
      rollout: classifyAgent(agent, now),
    });
  }
  return {
    selector,
    toVersion,
    targetCount,
    imageIntent: content.image ?? null,
    targets,
    truncated: targetCount > MAX_STATUS_AGENTS,
  };
};

export const startRollout = async ({
  team,
  selector: rawSelector,
  toVersion,
  expectedVersion,
  actor,
  reason,
  replaceActive = false,
}: {
  team: string;
  selector: unknown;
  toVersion: number;
  expectedVersion: number;
  actor: VersionHistoryActor;
  reason: string;
  replaceActive?: boolean;
}) => {
  await assertFleetTransactionsReady();
  const selector = parseSelector(rawSelector);
  setBusinessContext({
    teamId: team,
    userId: actor.userId,
    email: actor.email,
  });
  return withSpan('fleet.rollout.start', async span => {
    span.setAttributes({
      'hyperdx.fleet.expected_version': expectedVersion,
      'hyperdx.fleet.to_version': toVersion,
      'hyperdx.fleet.reason': reason,
    });
    const current = await getOrCreateFleetConfig(team);
    if (current.version !== expectedVersion) {
      rolloutOperationsCounter.add(1, {
        operation: 'start',
        outcome: 'conflict',
      });
      throw new RolloutRequestError(
        'FleetConfigVersionConflict',
        StatusCode.CONFLICT,
        'Fleet configuration version conflicted',
      );
    }
    if (current.activeRollout != null && !replaceActive) {
      rolloutOperationsCounter.add(1, {
        operation: 'start',
        outcome: 'overlap',
      });
      throw new RolloutRequestError(
        'FleetRolloutAlreadyActive',
        StatusCode.CONFLICT,
        'A fleet rollout is already active',
      );
    }
    if (replaceActive && toVersion !== current.lastKnownGoodVersion) {
      throw new RolloutRequestError(
        'FleetRollbackTargetConflict',
        StatusCode.CONFLICT,
        'Fleet rollback target no longer matches last-known-good',
      );
    }
    await resolveFleetConfigVersion(team, toVersion);
    if (
      replaceActive &&
      current.activeRollout != null &&
      !sameRolloutSelector(selector, current.activeRollout.selector)
    ) {
      throw new RolloutRequestError(
        'FleetRollbackSelectorConflict',
        StatusCode.CONFLICT,
        'Rollback must preserve the active rollout selector and enrolled cohort',
      );
    }
    const inheritedMembers = replaceActive
      ? current.activeRollout?.members
      : undefined;
    const updated = await persistRolloutAssignments(
      current,
      async session => {
        // Explicit rollback of a legacy rollout starts a new, visible snapshot.
        // A frozen cohort is never narrowed, even when its members disappeared.
        const { members, needsVersionChange } =
          inheritedMembers != null
            ? {
                needsVersionChange: true,
                members: inheritedMembers.map(
                  ({ instanceUid, enrollmentId }) => ({
                    instanceUid,
                    enrollmentId,
                  }),
                ),
              }
            : await snapshotTargets(
                team,
                selector,
                session,
                toVersion,
                current.lastKnownGoodVersion,
              );
        const targetCount = members.length;
        if (targetCount === 0) {
          rolloutOperationsCounter.add(1, {
            operation: 'start',
            outcome: 'zero_targets',
          });
          throw new RolloutRequestError(
            'FleetRolloutHasNoTargets',
            StatusCode.BAD_REQUEST,
            'Fleet rollout has no matching targets',
          );
        }

        const fromVersion =
          replaceActive && current.activeRollout != null
            ? current.activeRollout.fromVersion
            : toVersion < current.version
              ? current.version
              : current.lastKnownGoodVersion;
        if (
          fromVersion === toVersion &&
          !needsVersionChange &&
          !replaceActive
        ) {
          throw new RolloutRequestError(
            'FleetRolloutHasNoVersionChange',
            StatusCode.BAD_REQUEST,
            'Fleet rollout must change the delivered version',
          );
        }
        return {
          id: new mongoose.Types.ObjectId().toString(),
          selector,
          members,
          fromVersion,
          toVersion,
          createdBy: new mongoose.Types.ObjectId(actor.userId),
          at: new Date(),
        };
      },
      inheritedMembers != null,
    );
    rolloutOperationsCounter.add(1, {
      operation: 'start',
      outcome: 'success',
    });
    span.setAttribute(
      'hyperdx.fleet.target_count',
      updated.activeRollout?.members?.length ?? 0,
    );
    return updated;
  });
};

export const getRolloutStatus = async (team: string, now = new Date()) => {
  await assertFleetTransactionsReady();
  const current = await getOrCreateFleetConfig(team);
  if (current.activeRollout == null) {
    return {
      aggregate: 'inactive' as const,
      counts: emptyRolloutCounts(),
      totalTargets: 0,
      agents: [],
      truncated: false,
      activeRollout: null,
      completed: false,
    };
  }

  const activeRollout = current.activeRollout;
  const agents = await AgentModel.find({ team }).sort({ _id: 1 }).lean();
  const content = await resolveFleetConfigVersion(
    team,
    activeRollout.toVersion,
  );
  const summary = summarizeRollout(agents, activeRollout, now, content.image);
  let completed = false;
  let mayReconcile = summary.aggregate === 'healthy';
  if (
    mayReconcile &&
    content.image != null &&
    activeRollout.toVersion !== current.lastKnownGoodVersion
  ) {
    const lastKnownGood = await resolveFleetConfigVersion(
      team,
      current.lastKnownGoodVersion,
    );
    // Bootstrap the first image-bearing LKG, but keep a later healthy image
    // canary active. That previous immutable intent remains the rollback source
    // until the same path restores it. Config-only rollouts retain their
    // existing automatic reconciliation behavior.
    mayReconcile = lastKnownGood.image == null;
  }
  if (mayReconcile) {
    completed = await reconcileHealthyRollout(current, activeRollout, agents);
    if (!completed) {
      rolloutOperationsCounter.add(1, {
        operation: 'reconcile',
        outcome: 'evidence_changed',
      });
      return {
        ...summary,
        aggregate: 'partial' as const,
        activeRollout,
        completed: false,
        blockedReason: 'state-changed' as const,
      };
    }
    if (completed) {
      rolloutOperationsCounter.add(1, {
        operation: 'reconcile',
        outcome: 'success',
      });
    }
  }
  return { ...summary, activeRollout, completed };
};
