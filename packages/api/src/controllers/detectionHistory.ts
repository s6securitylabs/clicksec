import { DetectionCorrelationSchema } from '@hyperdx/common-utils/dist/detectionCorrelation';
import mongoose from 'mongoose';

import { webhookExists } from '@/controllers/webhook';
import Alert, { type IAlert } from '@/models/alert';
import Dashboard from '@/models/dashboard';
import {
  applyDetectionVersionedMutation,
  DETECTION_ENTITY_KIND,
} from '@/models/detectionVersionHistory';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import {
  type DetectionHistorySnapshot,
  isDetectionTombstone,
  type VersionHistoryActor,
  VersionHistoryModel,
} from '@/models/versionHistory';

const validObjectId = (id: string) => mongoose.Types.ObjectId.isValid(id);

const supportedDefinition = (rule: {
  correlation?: unknown;
  source?: unknown;
}) => {
  if (rule.correlation == null) return true;
  const parsed = DetectionCorrelationSchema.safeParse(rule.correlation);
  return (
    rule.source === 'saved_search' &&
    parsed.success &&
    parsed.data.shape === 'ordered-pair.v1'
  );
};

/** A recorded version references something that has since been deleted. */
export class RollbackReferenceMissingError extends Error {}

export { resolveActor } from '@/models/detectionVersionHistory';

/**
 * Version history for one detection, newest first. Returns null when the
 * detection does not exist *for this team*, so a cross-team request is
 * indistinguishable from a missing one and leaks no existence.
 */
export const listDetectionVersions = async (team: string, id: string) => {
  if (!validObjectId(id)) return null;
  const exists = await Alert.exists({ _id: id, team });
  if (exists == null) return null;
  return VersionHistoryModel.find({
    team,
    entityKind: DETECTION_ENTITY_KIND,
    entityId: id,
  })
    .sort({ version: -1 })
    .lean();
};

/**
 * Restore a detection to a previously recorded version. The restore is itself
 * recorded as a new version — history is append-only and is never rewritten.
 */
export const rollbackDetection = async (
  team: string,
  id: string,
  input: Readonly<{
    expectedVersion: number;
    targetVersion: number;
    reason?: string;
    forceDisabled?: boolean;
    supportedOnly?: boolean;
  }>,
  actor: VersionHistoryActor,
  at = new Date(),
): Promise<mongoose.HydratedDocument<IAlert> | null> => {
  if (!validObjectId(id)) return null;
  const current = await Alert.findOne({ _id: id, team });
  if (current == null) return null;
  if (input.supportedOnly && !supportedDefinition(current)) return null;

  const target = await VersionHistoryModel.findOne({
    team,
    entityKind: DETECTION_ENTITY_KIND,
    entityId: id,
    version: input.targetVersion,
  }).lean();
  // A tombstoned target has no rule definition to restore.
  if (
    target?.entityKind !== DETECTION_ENTITY_KIND ||
    isDetectionTombstone(target.after)
  ) {
    return null;
  }
  const restored: DetectionHistorySnapshot = target.after;
  if (input.supportedOnly && !supportedDefinition(restored)) return null;

  // Validate restored references before applying. A rollback can otherwise
  // point a detection at a webhook, saved search or dashboard that has since
  // been deleted, producing a rule that can never notify (P9-LOW-02).
  if (!isDetectionTombstone(restored)) {
    const webhookId =
      restored.channel?.type === 'webhook' ? restored.channel.webhookId : null;
    const checks: [
      string,
      string | null | undefined,
      () => PromiseLike<unknown>,
    ][] = [
      [
        'webhook',
        webhookId,
        async () =>
          (await webhookExists(team, String(webhookId))) ? true : null,
      ],
      [
        'saved search',
        restored.savedSearch,
        () => SavedSearch.exists({ _id: restored.savedSearch, team }),
      ],
      [
        'dashboard',
        restored.dashboard,
        () => Dashboard.exists({ _id: restored.dashboard, team }),
      ],
      [
        'Source',
        restored.query?.sourceId,
        () => Source.exists({ _id: restored.query?.sourceId, team }),
      ],
    ];
    for (const [label, value, exists] of checks) {
      if (value == null || !validObjectId(String(value))) continue;
      if ((await exists()) == null) {
        throw new RollbackReferenceMissingError(
          `Cannot roll back: the ${label} referenced by version ${input.targetVersion} no longer exists`,
        );
      }
    }
  }

  return applyDetectionVersionedMutation({
    team,
    detectionId: id,
    expectedVersion: input.expectedVersion,
    actor,
    at,
    reason: input.reason ?? `Rolled back to version ${input.targetVersion}`,
    mutate: () =>
      input.forceDisabled ? { ...restored, enabled: false } : restored,
  });
};
