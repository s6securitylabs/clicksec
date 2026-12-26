import mongoose from 'mongoose';

import Alert, { AlertState, type IAlert } from '@/models/alert';
import {
  type DetectionHistorySnapshot,
  DetectionHistorySnapshotSchema,
  insertVersionHistoryRecord,
  isDetectionTombstone,
  VersionConflictError,
  type VersionHistoryActor,
} from '@/models/versionHistory';
import type { ActiveDetectionHistorySnapshot } from '@/models/versionHistorySchema';
import { recordVersionedMutationOutcome } from '@/models/versionHistoryTelemetry';
import { findUserById } from '@/storage/teams/allTeams';
import { setBusinessContext, withSpan } from '@/utils/instrumentation';

export const DETECTION_ENTITY_KIND = 'detection' as const;

/**
 * Alerts predate version history, so existing documents have no `version`
 * field. Rather than depend on a backfill migration — the repo's migrate-mongo
 * scripts are dev-only and run from no deployment path — an absent `version` is
 * treated as version 1. The compare-and-set below therefore matches either the
 * exact version or, at version 1 only, its absence. Updates `$set` the next
 * version explicitly instead of `$inc`, because `$inc` on a missing field would
 * yield 1 rather than 2 and silently stall the sequence.
 */
const detectionVersionFilter = (
  expectedVersion: number,
): mongoose.FilterQuery<IAlert> =>
  expectedVersion === 1
    ? { $or: [{ version: 1 }, { version: { $exists: false } }] }
    : { version: expectedVersion };

/**
 * The rule definition only. Evaluation and operator state (`state`,
 * `silenced`, `executionErrors`) is deliberately excluded — see
 * DetectionHistorySnapshotSchema.
 */
export const detectionSnapshotFromDocument = (
  alert: mongoose.HydratedDocument<IAlert>,
): ActiveDetectionHistorySnapshot => {
  const plain = alert.toObject();
  const snapshot = DetectionHistorySnapshotSchema.parse({
    enabled: plain.enabled !== false && plain.state !== AlertState.DISABLED,
    correlation: plain.correlation ?? null,
    query: plain.query ?? null,
    name: plain.name ?? null,
    message: plain.message ?? null,
    note: plain.note ?? null,
    interval: plain.interval,
    threshold: plain.threshold,
    ...(plain.thresholdMax != null && { thresholdMax: plain.thresholdMax }),
    thresholdType: plain.thresholdType,
    ...(plain.scheduleOffsetMinutes != null && {
      scheduleOffsetMinutes: plain.scheduleOffsetMinutes,
    }),
    scheduleStartAt: plain.scheduleStartAt ?? null,
    channel: plain.channel,
    ...(plain.source != null && { source: plain.source }),
    groupBy: plain.groupBy ?? null,
    savedSearch: plain.savedSearch?.toString() ?? null,
    dashboard: plain.dashboard?.toString() ?? null,
    tileId: plain.tileId ?? null,
    numConsecutiveWindows: plain.numConsecutiveWindows ?? null,
  });
  if (isDetectionTombstone(snapshot))
    throw new Error('Active detection snapshot unavailable');
  return snapshot;
};

type DetectionMutationInput = Readonly<{
  team: string;
  detectionId: string;
  expectedVersion: number;
  actor: VersionHistoryActor;
  at?: Date;
  reason?: string;
  /** Return the next snapshot, or a tombstone to record a deletion. */
  mutate: (snapshot: Readonly<DetectionHistorySnapshot>) => unknown;
}>;

const outcomeOf = (error: unknown) =>
  error instanceof VersionConflictError ? 'conflict' : 'error';

const applyInSession = async (
  input: DetectionMutationInput,
  session: mongoose.ClientSession,
) => {
  const { team, detectionId, expectedVersion, actor, reason } = input;
  const at = input.at ?? new Date();
  const scope = { _id: detectionId, team };

  const current = await Alert.findOne({
    ...scope,
    ...detectionVersionFilter(expectedVersion),
  }).session(session);
  if (current == null) throw new VersionConflictError();

  const before = detectionSnapshotFromDocument(current);
  const after = DetectionHistorySnapshotSchema.parse(
    input.mutate(structuredClone(before)),
  );

  const nextVersion = expectedVersion + 1;
  const update = isDetectionTombstone(after)
    ? { $set: { version: nextVersion, tombstonedAt: at } }
    : {
        $set: {
          ...after,
          version: nextVersion,
          ...(current.state === AlertState.DISABLED &&
            after.enabled && { state: AlertState.OK }),
        },
        $unset: { tombstonedAt: 1 },
      };

  const updated = await Alert.findOneAndUpdate(
    { ...scope, ...detectionVersionFilter(expectedVersion) },
    update,
    { new: true, runValidators: true, session },
  );
  if (updated == null) throw new VersionConflictError();

  await insertVersionHistoryRecord(
    {
      team,
      entityKind: DETECTION_ENTITY_KIND,
      entityId: detectionId,
      version: nextVersion,
      actor,
      at,
      before,
      after,
      ...(reason != null && { reason }),
    },
    session,
  );
  return updated;
};

/**
 * Apply a detection mutation and record its version atomically. Concurrent
 * edits fail closed with VersionConflictError; the losing writer changes
 * nothing.
 */
export const applyDetectionVersionedMutation = async (
  input: DetectionMutationInput,
): Promise<mongoose.HydratedDocument<IAlert>> =>
  withSpan('version_history.apply_mutation', async span => {
    setBusinessContext({
      teamId: input.team,
      userId: input.actor.userId,
      email: input.actor.email,
    });
    span.setAttributes({
      'hyperdx.version_history.entity_kind': DETECTION_ENTITY_KIND,
      'hyperdx.version_history.entity_id': input.detectionId,
      'hyperdx.version_history.expected_version': input.expectedVersion,
    });

    const session = await Alert.db.startSession();
    try {
      let updated: mongoose.HydratedDocument<IAlert> | null = null;
      try {
        await session.withTransaction(
          async () => {
            updated = await applyInSession(input, session);
          },
          {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
          },
        );
        if (updated == null) throw new VersionConflictError();
        recordVersionedMutationOutcome(DETECTION_ENTITY_KIND, 'success');
        span.setAttribute(
          'hyperdx.version_history.result_version',
          input.expectedVersion + 1,
        );
        return updated;
      } catch (error) {
        recordVersionedMutationOutcome(DETECTION_ENTITY_KIND, outcomeOf(error));
        throw error;
      }
    } finally {
      await session.endSession();
    }
  });

type RecordedUpdateInput = Readonly<{
  team: string;
  detectionId: string;
  actor: VersionHistoryActor;
  at?: Date;
  reason?: string;
  /** Mongo update applied to the detection document. */
  update: mongoose.UpdateQuery<IAlert>;
}>;

/**
 * Apply an update to a detection and record its version in the same
 * transaction, using the document's current version as the compare-and-set
 * expectation. This gives provenance to the existing internal, external-API and
 * MCP update routes, which do not carry a client-supplied expected version.
 * Callers that DO supply one should use applyDetectionVersionedMutation, which
 * surfaces concurrent edits as VersionConflictError instead of resolving them.
 *
 * A write that leaves the rule definition unchanged records no version, so a
 * no-op save does not manufacture history.
 */
export const updateDetectionWithHistory = async (
  input: RecordedUpdateInput,
): Promise<mongoose.HydratedDocument<IAlert> | null> => {
  const { team, detectionId, actor, reason } = input;
  const at = input.at ?? new Date();
  if (!mongoose.Types.ObjectId.isValid(detectionId)) return null;
  const scope = { _id: detectionId, team };

  return withSpan('version_history.apply_mutation', async span => {
    setBusinessContext({
      teamId: team,
      userId: actor.userId,
      email: actor.email,
    });
    span.setAttributes({
      'hyperdx.version_history.entity_kind': DETECTION_ENTITY_KIND,
      'hyperdx.version_history.entity_id': detectionId,
    });

    const session = await Alert.db.startSession();
    try {
      let result: mongoose.HydratedDocument<IAlert> | null = null;
      try {
        await session.withTransaction(
          async () => {
            const current = await Alert.findOne(scope).session(session);
            if (current == null) {
              result = null;
              return;
            }
            const expectedVersion = current.version ?? 1;
            const before = detectionSnapshotFromDocument(current);
            const nextVersion = expectedVersion + 1;

            // Apply WITHOUT bumping the version first: a no-op save must not
            // advance alert.version with no history row behind it (P9-MED-01),
            // which would leave listDetectionVersions showing a gap.
            const applied = await Alert.findOneAndUpdate(
              { ...scope, ...detectionVersionFilter(expectedVersion) },
              input.update,
              { new: true, runValidators: true, session },
            );
            if (applied == null) throw new VersionConflictError();

            const after = detectionSnapshotFromDocument(applied);
            const changed = JSON.stringify(before) !== JSON.stringify(after);
            let updated = applied;
            if (changed) {
              const bumped = await Alert.findOneAndUpdate(
                { ...scope, ...detectionVersionFilter(expectedVersion) },
                { $set: { version: nextVersion } },
                { new: true, runValidators: true, session },
              );
              if (bumped == null) throw new VersionConflictError();
              updated = bumped;
            }
            if (changed) {
              await insertVersionHistoryRecord(
                {
                  team,
                  entityKind: DETECTION_ENTITY_KIND,
                  entityId: detectionId,
                  version: nextVersion,
                  actor,
                  at,
                  before,
                  after,
                  ...(reason != null && { reason }),
                },
                session,
              );
            }
            result = updated;
          },
          {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
          },
        );
        recordVersionedMutationOutcome(DETECTION_ENTITY_KIND, 'success');
        return result;
      } catch (error) {
        recordVersionedMutationOutcome(DETECTION_ENTITY_KIND, outcomeOf(error));
        throw error;
      }
    } finally {
      await session.endSession();
    }
  });
};

/** Record the creation of a detection as version 1. */
export const recordDetectionCreated = async (
  team: string,
  alert: mongoose.HydratedDocument<IAlert>,
  actor: VersionHistoryActor,
  at = new Date(),
): Promise<void> => {
  const session = await Alert.db.startSession();
  try {
    await session.withTransaction(async () => {
      await insertVersionHistoryRecord(
        {
          team,
          entityKind: DETECTION_ENTITY_KIND,
          entityId: alert._id.toString(),
          version: 1,
          actor,
          at,
          // Nothing existed before a creation, so the prior state is a tombstone.
          before: { tombstone: true },
          after: detectionSnapshotFromDocument(alert),
          reason: 'Detection created',
        },
        session,
      );
    });
    recordVersionedMutationOutcome(DETECTION_ENTITY_KIND, 'success');
  } catch (error) {
    recordVersionedMutationOutcome(DETECTION_ENTITY_KIND, outcomeOf(error));
    throw error;
  } finally {
    await session.endSession();
  }
};

/**
 * Resolve an actor from a user id. ActorSchema requires an email, so a user
 * that cannot be resolved yields null and the caller records no history rather
 * than inventing an actor.
 */
export const resolveActor = async (
  userId: mongoose.Types.ObjectId | string,
): Promise<VersionHistoryActor | null> => {
  if (!mongoose.Types.ObjectId.isValid(userId.toString())) return null;
  const user = await findUserById(
    new mongoose.Types.ObjectId(userId).toString(),
  );
  if (user?.email == null) return null;
  return { userId: user.id, email: user.email };
};

/**
 * Record a tombstone version for a detection about to be deleted, so the rule
 * that existed stays recoverable from history.
 */
export const recordDetectionDeleted = async (
  team: string,
  alert: mongoose.HydratedDocument<IAlert>,
  actor: VersionHistoryActor,
  at = new Date(),
): Promise<void> => {
  const nextVersion = (alert.version ?? 1) + 1;
  const session = await Alert.db.startSession();
  try {
    await session.withTransaction(async () => {
      await insertVersionHistoryRecord(
        {
          team,
          entityKind: DETECTION_ENTITY_KIND,
          entityId: alert._id.toString(),
          version: nextVersion,
          actor,
          at,
          before: detectionSnapshotFromDocument(alert),
          after: { tombstone: true },
          reason: 'Detection deleted',
        },
        session,
      );
    });
    recordVersionedMutationOutcome(DETECTION_ENTITY_KIND, 'success');
  } catch (error) {
    recordVersionedMutationOutcome(DETECTION_ENTITY_KIND, outcomeOf(error));
    throw error;
  } finally {
    await session.endSession();
  }
};
