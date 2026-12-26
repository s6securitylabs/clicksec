import {
  type AgentClassification,
  type AgentStatusInput,
  classifyAgent,
} from '@/fleet/agentStatus';
import type { ImageIntent } from '@/fleet/fleetConfigSchema';
import type { IPersistedAgentAttribute } from '@/models/agent';

export type UpgradeState =
  | 'not-targeted'
  | 'awaiting-restart'
  | 'unexpected-instance'
  | 'version-unreported'
  | 'wrong-version'
  | 'config-pending'
  | 'config-applying'
  | 'failed'
  | 'stale'
  | 'upgraded';

export type UpgradeConfigState =
  | 'pending'
  | 'applying'
  | 'applied'
  | 'failed'
  | 'stale';

export type UpgradeAgentInput = AgentStatusInput & {
  instanceUid: string;
  createdAt: Date;
  configVersion?: number;
  agentDescription?: {
    identifyingAttributes: IPersistedAgentAttribute[];
    nonIdentifyingAttributes: IPersistedAgentAttribute[];
  };
};

type UpgradeTarget = {
  targeted: boolean;
  rolloutStartedAt: Date;
  toVersion: number;
  imageIntent: ImageIntent;
};

export const getReportedServiceVersion = (
  description: UpgradeAgentInput['agentDescription'],
): string | undefined => {
  const versions = new Set(
    [
      ...(description?.identifyingAttributes ?? []),
      ...(description?.nonIdentifyingAttributes ?? []),
    ]
      .filter(attribute => attribute.key === 'service.version')
      .map(attribute => attribute.stringValue)
      .filter((value): value is string => value != null),
  );
  return versions.size === 1 ? [...versions][0] : undefined;
};

const deriveConfigState = (
  agent: UpgradeAgentInput,
  classification: AgentClassification,
  target: UpgradeTarget,
): UpgradeConfigState => {
  if (classification.rollout === 'stale') return 'stale';
  if (classification.rollout === 'failed') return 'failed';
  if (classification.rollout === 'applying') return 'applying';

  const offeredAt = agent.offeredAt?.getTime();
  const targetWasOffered =
    agent.configVersion === target.toVersion &&
    offeredAt != null &&
    Number.isFinite(offeredAt) &&
    offeredAt >= target.rolloutStartedAt.getTime();
  return targetWasOffered && classification.rollout === 'applied'
    ? 'applied'
    : 'pending';
};

export const projectAgentUpgrade = (
  agent: UpgradeAgentInput,
  target: UpgradeTarget,
  now: Date,
) => {
  const rollout = classifyAgent(agent, now, target.rolloutStartedAt);
  const rolloutStartedAt = target.rolloutStartedAt.getTime();
  const createdAt = agent.createdAt.getTime();
  const lastSeen = agent.lastSeen.getTime();
  const sameInstance =
    Number.isFinite(createdAt) &&
    Number.isFinite(rolloutStartedAt) &&
    createdAt <= rolloutStartedAt;
  const reEnrolled =
    sameInstance && Number.isFinite(lastSeen) && lastSeen > rolloutStartedAt;
  const reportedVersion = getReportedServiceVersion(agent.agentDescription);
  const versionState =
    reportedVersion == null
      ? ('unreported' as const)
      : reportedVersion === target.imageIntent.expectedServiceVersion
        ? ('expected' as const)
        : ('wrong' as const);
  const configState = deriveConfigState(agent, rollout, target);

  let state: UpgradeState;
  if (!target.targeted) state = 'not-targeted';
  else if (configState === 'stale') state = 'stale';
  else if (configState === 'failed') state = 'failed';
  else if (!sameInstance) state = 'unexpected-instance';
  else if (!reEnrolled) state = 'awaiting-restart';
  else if (versionState === 'unreported') state = 'version-unreported';
  else if (versionState === 'wrong') state = 'wrong-version';
  else if (configState === 'applying') state = 'config-applying';
  else if (configState === 'pending') state = 'config-pending';
  else state = 'upgraded';

  return {
    state,
    upgraded: state === 'upgraded',
    identity: {
      instanceUid: agent.instanceUid,
      sameInstance,
      reEnrolled,
    },
    version: {
      expected: target.imageIntent.expectedServiceVersion,
      ...(reportedVersion != null ? { reported: reportedVersion } : {}),
      state: versionState,
    },
    config: {
      expectedVersion: target.toVersion,
      ...(agent.configVersion != null
        ? { reportedVersion: agent.configVersion }
        : {}),
      state: configState,
    },
    rollout,
  };
};
