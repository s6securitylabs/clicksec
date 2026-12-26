import { createHash } from 'crypto';

import { freezeQuiesceDenominator } from '@/lifecycle/quiesceContract';
import { hasActiveLakeFirehose } from '@/pipelines/lakeFirehoseAvailability';
import {
  hasUnfencedNonLogDelivery,
  supportsDurableLifecycleDelivery,
} from '@/pipelines/lifecycleDeliveryPolicy';
import type { PipelineDefinition } from '@/pipelines/schema';

const EFFECTIVE_RETENTION_MS = 86_400_000;
const SAFETY_MARGIN_MS = 3_600_000;
const MAX_GATEWAY_AGE_MS = 120_000;

type MutationKind = 'mutation' | 'delete' | 'disable' | 'import' | 'rollback';

type GatewayAgent = {
  role: 'edge' | 'gateway';
  lastSeen: Date;
  labels?: Record<string, string>;
  componentInventory?: {
    connectors?: string[];
    extensions?: string[];
  };
};

type SelectionInput = {
  teamId: string;
  pipelineId: string;
  kind: MutationKind;
  before: PipelineDefinition;
  after: PipelineDefinition | null;
  intentScope?: string;
  agents: readonly GatewayAgent[];
  now: Date;
};

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value != null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
};

const digest = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');

export const lifecycleCandidateDigest = (
  kind: MutationKind,
  after: PipelineDefinition | null,
  intentScope?: string,
) => digest({ kind, after, ...(intentScope == null ? {} : { intentScope }) });

const unsupported = (reason: string) =>
  ({ status: 'unsupported', reason }) as const;

export const selectPipelineLifecycleMutation = (input: SelectionInput) => {
  if (!input.before.enabled || input.before.target.role !== 'gateway') {
    return unsupported('prior-pipeline-not-enabled-gateway');
  }
  // A gateway is sent no reply at all while this pipeline is on, so it could
  // never confirm the change.
  if (hasActiveLakeFirehose(input.before)) {
    return unsupported('lake-firehose-unavailable');
  }
  if (!supportsDurableLifecycleDelivery(input.before)) {
    return unsupported('source-or-signal-not-losslessly-gated');
  }
  if (input.after?.enabled && !supportsDurableLifecycleDelivery(input.after)) {
    return unsupported('candidate-source-topology-not-losslessly-gated');
  }

  if (
    hasUnfencedNonLogDelivery(input.before) ||
    (input.after?.enabled && hasUnfencedNonLogDelivery(input.after))
  ) {
    return unsupported('non-log-lifecycle-not-admitted');
  }

  const members: Array<{ gatewayId: string; incarnation: string }> = [];
  for (const agent of input.agents) {
    if (agent.role !== 'gateway') continue;
    const gatewayId = agent.labels?.['gateway-id'];
    const incarnation = agent.labels?.['gateway-incarnation'];
    if (
      input.now.getTime() - agent.lastSeen.getTime() > MAX_GATEWAY_AGE_MS ||
      !gatewayId ||
      !incarnation ||
      !agent.componentInventory?.connectors?.includes('clicksec_lifecycle') ||
      !agent.componentInventory.extensions?.includes('file_storage') ||
      !agent.componentInventory.extensions.includes('opamp')
    ) {
      return unsupported('gateway-capability-or-contact-unknown');
    }
    members.push({ gatewayId, incarnation });
  }
  if (members.length === 0) return unsupported('gateway-membership-empty');
  members.sort((left, right) =>
    `${left.gatewayId}/${left.incarnation}`.localeCompare(
      `${right.gatewayId}/${right.incarnation}`,
    ),
  );

  const priorDigest = digest(input.before);
  const candidateDigest = lifecycleCandidateDigest(
    input.kind,
    input.after,
    input.intentScope,
  );
  const intentDigest = digest({
    teamId: input.teamId,
    pipelineId: input.pipelineId,
    priorDigest,
    candidateDigest,
    members,
  });
  const operationId = intentDigest.slice(0, 24);
  const fenceEpoch = Number.parseInt(intentDigest.slice(0, 12), 16) || 1;
  const deadline = new Date(input.now.getTime() + 60 * 60_000);
  const horizon = {
    effectiveMs: EFFECTIVE_RETENTION_MS,
    safetyMarginMs: SAFETY_MARGIN_MS,
    earliestRequiredAt: input.now,
  };
  const denominator = freezeQuiesceDenominator({
    teamId: input.teamId,
    pipelineId: input.pipelineId,
    operationId,
    prior: { revision: input.before.version, digest: priorDigest },
    candidate: {
      revision: input.before.version + 1,
      digest: candidateDigest,
    },
    members,
    sinks: input.before.destinations
      .filter(
        destination =>
          destination.enabled &&
          destination.signals.includes('logs') &&
          input.before.routes.some(route => route.to === destination.name),
      )
      .map(destination => destination.destinationId)
      .sort(),
    archiveProfile: 'durable',
    fenceEpoch,
    frozenAt: input.now.toISOString(),
    retention: {
      effectiveMs: horizon.effectiveMs,
      safetyMarginMs: horizon.safetyMarginMs,
      earliestRequiredAt: horizon.earliestRequiredAt.toISOString(),
    },
  });
  return {
    status: 'selected',
    operationId,
    intentDigest,
    candidateDigest,
    deadline,
    horizon,
    denominator,
  } as const;
};
