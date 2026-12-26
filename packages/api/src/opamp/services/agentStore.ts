import mongoose from 'mongoose';

import {
  AgentModel,
  IAgent,
  IPersistedAgentAttribute,
  PersistedRemoteConfigStatus,
} from '@/models/agent';
import {
  Agent,
  AgentAttribute,
  AgentDescription,
  AgentEnrollmentIdentity,
  ComponentInventory,
  PipelineRefusal,
} from '@/opamp/models/agent';
import {
  remoteConfigStatusName,
  truncateAttr,
} from '@/opamp/utils/agentTelemetry';
import { setBusinessContext } from '@/utils/instrumentation';

const MAX_DESCRIPTION_ATTRIBUTES = 64;

const toPersistedStatus = (
  status: unknown,
): PersistedRemoteConfigStatus | undefined => {
  switch (remoteConfigStatusName(status)) {
    case 'UNSET':
      return 'UNSET';
    case 'APPLIED':
      return 'APPLIED';
    case 'APPLYING':
      return 'APPLYING';
    case 'FAILED':
      return 'FAILED';
    default:
      return undefined;
  }
};

const bufferToHex = (value: Buffer | undefined): string | undefined =>
  value?.toString('hex');

const sanitizeAttributes = (
  attributes: AgentAttribute[] | undefined,
): IPersistedAgentAttribute[] =>
  (attributes ?? [])
    .slice(0, MAX_DESCRIPTION_ATTRIBUTES)
    .flatMap<IPersistedAgentAttribute>(attribute => {
      const key = truncateAttr(String(attribute.key), 128);
      if (attribute.value.stringValue != null) {
        return [
          { key, stringValue: truncateAttr(attribute.value.stringValue) },
        ];
      }
      if (attribute.value.intValue != null) {
        return [{ key, intValue: attribute.value.intValue }];
      }
      if (attribute.value.doubleValue != null) {
        return [{ key, doubleValue: attribute.value.doubleValue }];
      }
      if (attribute.value.boolValue != null) {
        return [{ key, boolValue: attribute.value.boolValue }];
      }
      return [];
    });

const persistDescription = (
  description: AgentDescription | undefined,
): IAgent['agentDescription'] | undefined => {
  if (!description) return undefined;
  return {
    identifyingAttributes: sanitizeAttributes(
      description.identifyingAttributes,
    ),
    nonIdentifyingAttributes: sanitizeAttributes(
      description.nonIdentifyingAttributes,
    ),
  };
};

const hydrateAttributes = (
  attributes: IPersistedAgentAttribute[],
): AgentAttribute[] =>
  attributes.map(attribute => ({
    key: attribute.key,
    // Persisted subdocuments expose scalar getters; spreading them copies
    // Mongoose internals instead of their values. Admit only protocol fields.
    value: {
      ...(attribute.stringValue != null
        ? { stringValue: attribute.stringValue }
        : {}),
      ...(attribute.intValue != null ? { intValue: attribute.intValue } : {}),
      ...(attribute.doubleValue != null
        ? { doubleValue: attribute.doubleValue }
        : {}),
      ...(attribute.boolValue != null
        ? { boolValue: attribute.boolValue }
        : {}),
    },
  }));

const hydrateAgent = (document: IAgent): Agent => ({
  instanceUid: Buffer.from(document.instanceUid, 'hex'),
  enrollmentId: document._id.toString(),
  requiresClientCertificate: document.requiresClientCertificate === true,
  sequenceNum: document.sequenceNum,
  capabilities: document.capabilities,
  lastSeen: document.lastSeen,
  team: document.team.toString(),
  role: document.role,
  ...(document.labels
    ? { labels: Object.fromEntries(document.labels.entries()) }
    : {}),
  ...(document.agentDescription
    ? {
        agentDescription: {
          identifyingAttributes: hydrateAttributes(
            document.agentDescription.identifyingAttributes,
          ),
          nonIdentifyingAttributes: hydrateAttributes(
            document.agentDescription.nonIdentifyingAttributes,
          ),
        },
      }
    : {}),
  ...(document.remoteConfigStatus
    ? {
        remoteConfigStatus: {
          ...(document.remoteConfigStatus.status
            ? { status: document.remoteConfigStatus.status }
            : { status: 'UNSET' as const }),
          ...(document.remoteConfigStatus.errorMessage
            ? { errorMessage: document.remoteConfigStatus.errorMessage }
            : {}),
          ...(document.remoteConfigStatus.lastRemoteConfigHash
            ? {
                lastRemoteConfigHash: Buffer.from(
                  document.remoteConfigStatus.lastRemoteConfigHash,
                  'hex',
                ),
              }
            : {}),
        },
      }
    : {}),
  ...(document.offeredHash
    ? { offeredHash: Buffer.from(document.offeredHash, 'hex') }
    : {}),
  ...(document.desiredConfigVersion != null
    ? { desiredConfigVersion: document.desiredConfigVersion }
    : {}),
  ...(document.desiredRolloutId != null
    ? { desiredRolloutId: document.desiredRolloutId }
    : {}),
  ...(document.offeredRolloutId != null
    ? { offeredRolloutId: document.offeredRolloutId }
    : {}),
  ...(document.configVersion != null
    ? { configVersion: document.configVersion }
    : {}),
  ...(document.offeredAt ? { offeredAt: document.offeredAt } : {}),
  ...(document.effectiveConfigHash
    ? {
        effectiveConfigHash: Buffer.from(document.effectiveConfigHash, 'hex'),
      }
    : {}),
  ...(document.effectiveConfigSizeBytes != null
    ? { effectiveConfigSizeBytes: document.effectiveConfigSizeBytes }
    : {}),
  ...(document.componentInventory
    ? {
        componentInventory: {
          receivers: [...document.componentInventory.receivers],
          processors: [...document.componentInventory.processors],
          exporters: [...document.componentInventory.exporters],
          extensions: [...document.componentInventory.extensions],
          connectors: [...document.componentInventory.connectors],
          hash: document.componentInventory.hash,
          reportedAt: document.componentInventory.reportedAt,
        },
      }
    : {}),
  ...(document.componentInventoryUnknownReason
    ? {
        componentInventoryUnknownReason:
          document.componentInventoryUnknownReason,
      }
    : {}),
  ...(document.componentInventoryUnknownHash
    ? { componentInventoryUnknownHash: document.componentInventoryUnknownHash }
    : {}),
  ...(document.health
    ? {
        health: {
          healthy: document.health.healthy,
          ...(document.health.unhealthySince
            ? { unhealthySince: document.health.unhealthySince }
            : {}),
          reportedAt: document.health.reportedAt,
          ...(document.health.appliedConfigHash
            ? { appliedConfigHash: document.health.appliedConfigHash }
            : {}),
        },
      }
    : {}),
  ...(document.lastPipelineRefusal
    ? {
        lastPipelineRefusal: {
          reason: document.lastPipelineRefusal.reason,
          ...(document.lastPipelineRefusal.missing
            ? { missing: [...document.lastPipelineRefusal.missing] }
            : {}),
          ...(document.lastPipelineRefusal.pipelineIds
            ? { pipelineIds: [...document.lastPipelineRefusal.pipelineIds] }
            : {}),
          at: document.lastPipelineRefusal.at,
        },
      }
    : {}),
});

type AgentPersistenceSet = Omit<Partial<IAgent>, 'labels'> & {
  labels?: Record<string, string>;
};

const buildSet = (agent: Agent): AgentPersistenceSet => {
  const persistedStatus = toPersistedStatus(agent.remoteConfigStatus?.status);
  const description = persistDescription(agent.agentDescription);
  const hasDescription =
    description != null &&
    (description.identifyingAttributes.length > 0 ||
      description.nonIdentifyingAttributes.length > 0);

  return {
    sequenceNum: agent.sequenceNum,
    capabilities: agent.capabilities,
    lastSeen: new Date(),
    ...(hasDescription ? { agentDescription: description } : {}),
    ...(agent.remoteConfigStatus
      ? {
          remoteConfigStatus: {
            ...(persistedStatus ? { status: persistedStatus } : {}),
            ...(agent.remoteConfigStatus.errorMessage
              ? {
                  errorMessage: truncateAttr(
                    agent.remoteConfigStatus.errorMessage,
                  ),
                }
              : {}),
            ...(agent.remoteConfigStatus.lastRemoteConfigHash
              ? {
                  lastRemoteConfigHash: bufferToHex(
                    agent.remoteConfigStatus.lastRemoteConfigHash,
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(agent.effectiveConfigHash
      ? { effectiveConfigHash: bufferToHex(agent.effectiveConfigHash) }
      : {}),
    ...(agent.effectiveConfigSizeBytes != null
      ? { effectiveConfigSizeBytes: agent.effectiveConfigSizeBytes }
      : {}),
    ...(agent.health ? { health: agent.health } : {}),
  };
};

export class AgentTeamMismatchError extends Error {
  constructor(
    readonly instanceUid: string,
    readonly existingTeamId: string,
    readonly requestedTeamId: string,
  ) {
    super('Agent instance is already enrolled to another team');
    this.name = 'AgentTeamMismatchError';
  }
}

export const upsertFromStatusReport = async (
  agent: Agent,
  identity: AgentEnrollmentIdentity,
): Promise<Agent> => {
  const instanceUid = bufferToHex(agent.instanceUid);
  if (!instanceUid) throw new Error('Agent instanceUid is required');

  const team = new mongoose.Types.ObjectId(identity.teamId);

  const update = {
    $set: buildSet(agent),
    $setOnInsert: {
      instanceUid,
      team,
      role: identity.role,
      labels: identity.labels,
    },
  };
  const options = { new: true, runValidators: true, upsert: true } as const;

  try {
    const document = await AgentModel.findOneAndUpdate(
      { instanceUid, team },
      update,
      options,
    );
    // Insert-side upserts can return null. Only persisted identity/intent may
    // authorize an offer; the incoming report has neither authoritative field.
    return hydrateAgent(
      document ?? (await AgentModel.findOne({ instanceUid, team }).orFail()),
    );
  } catch (error) {
    if (
      !(
        error instanceof mongoose.mongo.MongoServerError && error.code === 11000
      )
    ) {
      throw error;
    }
    const existing = await AgentModel.findOne({ instanceUid }, { team: 1 });
    if (existing && existing.team.toString() !== identity.teamId) {
      throw new AgentTeamMismatchError(
        instanceUid,
        existing.team.toString(),
        identity.teamId,
      );
    }
    const document = await AgentModel.findOneAndUpdate(
      { instanceUid, team },
      update,
      options,
    ).orFail();
    return hydrateAgent(document);
  }
};

export const findByInstanceUidForTeam = async (
  instanceUid: Buffer | string,
  teamId: string,
): Promise<Agent | undefined> => {
  const key = Buffer.isBuffer(instanceUid)
    ? bufferToHex(instanceUid)
    : instanceUid;
  const document = await AgentModel.findOne({ instanceUid: key, team: teamId });
  return document ? hydrateAgent(document) : undefined;
};

export const findAllForTeam = async (teamId: string): Promise<Agent[]> => {
  const documents = await AgentModel.find({ team: teamId }).sort({ _id: 1 });
  return documents.map(hydrateAgent);
};

export const setComponentInventory = async (
  instanceUid: Buffer | string,
  teamId: string,
  inventory: ComponentInventory,
): Promise<boolean> => {
  const key = Buffer.isBuffer(instanceUid)
    ? bufferToHex(instanceUid)
    : instanceUid;
  const result = await AgentModel.updateOne(
    {
      instanceUid: key,
      team: teamId,
      'componentInventory.hash': { $ne: inventory.hash },
    },
    {
      $set: { componentInventory: inventory },
      $unset: {
        componentInventoryUnknownReason: 1,
        componentInventoryUnknownHash: 1,
      },
    },
    { runValidators: true },
  );
  return result.modifiedCount === 1;
};

export class AgentOfferSupersededError extends Error {
  constructor() {
    super('Agent enrollment or desired assignment changed before the offer');
    this.name = 'AgentOfferSupersededError';
  }
}

export const setOfferedConfig = async (
  instanceUid: Buffer | string,
  teamId: string,
  offer: {
    offeredHash: string;
    configVersion: number;
    offeredAt: Date;
    offeredRolloutId?: string;
  },
  guard: {
    enrollmentId: string | undefined;
    desiredConfigVersion?: number;
    desiredRolloutId?: string;
    offeredRolloutId?: string;
    offeredHash: string | undefined;
    configVersion: number | undefined;
  },
): Promise<boolean> => {
  setBusinessContext({ teamId });
  if (
    guard?.enrollmentId == null ||
    !/^[0-9a-f]{24}$/.test(guard.enrollmentId) ||
    guard.desiredRolloutId !== offer.offeredRolloutId ||
    (guard.desiredConfigVersion != null &&
      guard.desiredConfigVersion !== offer.configVersion)
  )
    throw new AgentOfferSupersededError();
  const key = Buffer.isBuffer(instanceUid)
    ? bufferToHex(instanceUid)
    : instanceUid;
  const identity = {
    _id: guard.enrollmentId,
    instanceUid: key,
    team: teamId,
    desiredConfigVersion: guard.desiredConfigVersion ?? { $exists: false },
    desiredRolloutId: guard.desiredRolloutId ?? { $exists: false },
  };
  const result = await AgentModel.updateOne(
    {
      ...identity,
      offeredHash: guard.offeredHash ?? { $exists: false },
      configVersion: guard.configVersion ?? { $exists: false },
      offeredRolloutId: guard.offeredRolloutId ?? { $exists: false },
      $or: [
        { offeredHash: { $ne: offer.offeredHash } },
        { configVersion: { $ne: offer.configVersion } },
        { offeredRolloutId: { $ne: offer.offeredRolloutId ?? null } },
      ],
    },
    { $set: offer },
    { runValidators: true },
  );
  if (result.modifiedCount === 1) return true;
  // An unchanged offer is safe only while the exact enrollment and intent
  // still match. A failed changed-only update alone cannot distinguish them.
  const unchanged = await AgentModel.exists({
    ...identity,
    offeredHash: offer.offeredHash,
    configVersion: offer.configVersion,
    offeredRolloutId: offer.offeredRolloutId ?? { $exists: false },
  });
  if (unchanged == null) throw new AgentOfferSupersededError();
  return false;
};

/** One durable refresh per offer per interval, shared by API replicas and restarts. */
export const claimHealthProofRequest = async (
  instanceUid: Buffer | string,
  teamId: string,
  guard: {
    enrollmentId: string | undefined;
    desiredConfigVersion?: number;
    desiredRolloutId?: string;
    offeredRolloutId?: string;
    offeredHash: string;
    configVersion: number;
  },
): Promise<boolean> => {
  setBusinessContext({ teamId });
  if (guard.enrollmentId == null || !/^[0-9a-f]{24}$/.test(guard.enrollmentId))
    return false;
  const result = await AgentModel.updateOne(
    {
      _id: guard.enrollmentId,
      instanceUid: Buffer.isBuffer(instanceUid)
        ? bufferToHex(instanceUid)
        : instanceUid,
      team: teamId,
      desiredConfigVersion: guard.desiredConfigVersion ?? { $exists: false },
      desiredRolloutId: guard.desiredRolloutId ?? { $exists: false },
      offeredRolloutId: guard.offeredRolloutId ?? { $exists: false },
      offeredHash: guard.offeredHash,
      configVersion: guard.configVersion,
      $or: [
        { 'healthProofRequest.offeredHash': { $ne: guard.offeredHash } },
        { 'healthProofRequest.requestedAt': { $exists: false } },
        {
          $expr: {
            $lte: [
              '$healthProofRequest.requestedAt',
              { $subtract: ['$$NOW', 30_000] },
            ],
          },
        },
      ],
    },
    {
      $set: { 'healthProofRequest.offeredHash': guard.offeredHash },
      // Use database time for both the claim and comparison across API replicas.
      $currentDate: { 'healthProofRequest.requestedAt': true },
    },
    { runValidators: true, timestamps: false },
  );
  return result.modifiedCount === 1;
};

export const markComponentInventoryOversized = async (
  instanceUid: Buffer | string,
  teamId: string,
  hash?: string,
): Promise<boolean> => {
  const key = Buffer.isBuffer(instanceUid)
    ? bufferToHex(instanceUid)
    : instanceUid;
  const result = await AgentModel.updateOne(
    {
      instanceUid: key,
      team: teamId,
      $nor: [
        {
          componentInventoryUnknownReason: 'oversized_report',
          ...(hash
            ? { componentInventoryUnknownHash: hash }
            : { componentInventoryUnknownHash: { $exists: false } }),
        },
      ],
    },
    {
      $set: {
        componentInventoryUnknownReason: 'oversized_report',
        ...(hash ? { componentInventoryUnknownHash: hash } : {}),
      },
      $unset: {
        componentInventory: 1,
        ...(hash ? {} : { componentInventoryUnknownHash: 1 }),
      },
    },
    { runValidators: true },
  );
  return result.modifiedCount === 1;
};

export const setLastPipelineRefusal = async (
  instanceUid: Buffer | string,
  teamId: string,
  refusal: PipelineRefusal | undefined,
): Promise<void> => {
  const key = Buffer.isBuffer(instanceUid)
    ? bufferToHex(instanceUid)
    : instanceUid;
  await AgentModel.updateOne(
    { instanceUid: key, team: teamId },
    refusal
      ? { $set: { lastPipelineRefusal: refusal } }
      : { $unset: { lastPipelineRefusal: 1 } },
    { runValidators: true },
  );
};
