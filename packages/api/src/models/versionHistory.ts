import mongoose from 'mongoose';

import {
  FleetConfigContentSchema,
  FleetConfigValidationError,
} from '@/fleet/fleetConfigSchema';
import type { FleetConfigModelType, IFleetConfig } from '@/models/fleetConfig';
import type { IPipeline, PipelineModelType } from '@/models/pipeline';
import { VersionConflictError } from '@/models/versionHistoryErrors';
import {
  ActorSchema,
  isPipelineTombstone,
  type PipelineHistorySnapshot,
  PipelineHistorySnapshotSchema,
  pipelineSnapshotFromDocument,
  type VersionHistoryActor,
  VersionHistoryRecordSchema,
} from '@/models/versionHistorySchema';
import { recordVersionedMutationOutcome } from '@/models/versionHistoryTelemetry';
import { PipelineValidationError } from '@/pipelines/errors';
import { teamIdOf } from '@/storage/core';
import { addVersion } from '@/storage/versions';
import { setBusinessContext, withSpan } from '@/utils/instrumentation';

export { VersionConflictError } from '@/models/versionHistoryErrors';
// Only for controllers/detectionHistory.ts, until #86 is done with it, and tests.
export { VersionHistoryModel } from '@/models/versionHistoryRecord';
export {
  type ActiveDetectionHistorySnapshot,
  type DetectionHistorySnapshot,
  DetectionHistorySnapshotSchema,
  isDetectionTombstone,
  isPipelineTombstone,
  type IVersionHistory,
  type PipelineHistorySnapshot,
  PipelineHistorySnapshotSchema,
  pipelineSnapshotFromDocument,
  VERSION_HISTORY_ENTITY_KINDS,
  type VersionHistoryActor,
  type VersionHistoryRecord,
  VersionHistoryRecordSchema,
} from '@/models/versionHistorySchema';

type VersionedMutationFilter = Readonly<{
  _id: mongoose.Types.ObjectId | string;
  team: mongoose.Types.ObjectId | string;
}>;

type MutationMetadata = {
  filter: VersionedMutationFilter;
  expectedVersion: number;
  actor: VersionHistoryActor;
  at?: Date;
  reason?: string;
};

type ApplyFleetVersionedMutationInput = MutationMetadata & {
  model: FleetConfigModelType;
  mutate: (content: Readonly<Record<string, unknown>>) => unknown;
};

type ApplyPipelineVersionedMutationInput = MutationMetadata & {
  model: PipelineModelType;
  mutate: (snapshot: Readonly<PipelineHistorySnapshot>) => unknown;
  /** Runs in the same transaction as the write. Throw to refuse the change. */
  precondition?: (session: mongoose.ClientSession) => Promise<void>;
};

type ApplyVersionedMutationInput =
  | ApplyFleetVersionedMutationInput
  | ApplyPipelineVersionedMutationInput;

type VersionedDocument =
  | mongoose.HydratedDocument<IFleetConfig>
  | mongoose.HydratedDocument<IPipeline>;

const mutationOutcome = (error: unknown) => {
  if (error instanceof VersionConflictError) return 'conflict';
  if (error instanceof FleetConfigValidationError) {
    return 'rejected';
  }
  if (error instanceof PipelineValidationError) return 'rejected';
  return 'error';
};

export const insertVersionHistoryRecord = async (
  record: unknown,
  session: mongoose.ClientSession,
): Promise<void> => {
  const { team, ...version } = VersionHistoryRecordSchema.parse(record);
  await addVersion(teamIdOf(team), version, session);
};

// A team cannot have two pipelines with one name, and a deleted pipeline keeps
// its row. Renaming that row lets the name be used again. The history record
// keeps the real name.
const pipelineUpdate = (
  snapshot: PipelineHistorySnapshot,
  at: Date,
  id: string,
) =>
  isPipelineTombstone(snapshot)
    ? {
        $set: { tombstonedAt: at, name: `Deleted pipeline ${id}` },
        $inc: { version: 1 },
      }
    : {
        $set: snapshot,
        $unset: { tombstonedAt: 1 },
        $inc: { version: 1 },
      };

const validateMutationMetadata = (input: ApplyVersionedMutationInput) => {
  const { model, filter, expectedVersion, actor } = input;
  const teamId = filter.team.toString();
  const entityId = filter._id.toString();
  const entityKind = model.getVersionHistoryEntityKind();
  if (
    !mongoose.Types.ObjectId.isValid(teamId) ||
    !mongoose.Types.ObjectId.isValid(entityId) ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1 ||
    expectedVersion === Number.MAX_SAFE_INTEGER ||
    !ActorSchema.safeParse(actor).success
  ) {
    throw entityKind === 'fleet-config'
      ? new FleetConfigValidationError(['history'])
      : new PipelineValidationError(['history']);
  }
  return { teamId, entityId, entityKind };
};

const isFleetMutation = (
  input: ApplyVersionedMutationInput,
): input is ApplyFleetVersionedMutationInput =>
  input.model.getVersionHistoryEntityKind() === 'fleet-config';

const applyFleetMutationInSession = async (
  input: ApplyFleetVersionedMutationInput,
  session: mongoose.ClientSession,
) => {
  const {
    filter,
    expectedVersion,
    actor,
    at = new Date(),
    mutate,
    reason,
  } = input;
  const { teamId, entityId } = validateMutationMetadata(input);
  const current = await input.model
    .findOne({ ...filter, version: expectedVersion })
    .session(session);
  if (current == null) throw new VersionConflictError();
  const before = FleetConfigContentSchema.safeParse(
    structuredClone(current.content),
  );
  if (!before.success) throw new FleetConfigValidationError(['content']);
  const after = FleetConfigContentSchema.safeParse(
    mutate(structuredClone(before.data)),
  );
  if (!after.success) throw new FleetConfigValidationError(['content']);
  const updated = await input.model.findOneAndUpdate(
    { ...filter, version: expectedVersion },
    { $set: { content: after.data }, $inc: { version: 1 } },
    { new: true, runValidators: true, session },
  );
  if (updated == null) throw new VersionConflictError();
  await insertVersionHistoryRecord(
    {
      team: teamId,
      entityKind: 'fleet-config',
      entityId,
      version: expectedVersion + 1,
      actor,
      at,
      before: before.data,
      after: after.data,
      reason,
    },
    session,
  );
  return updated;
};

const applyPipelineMutationInSession = async (
  input: ApplyPipelineVersionedMutationInput,
  session: mongoose.ClientSession,
) => {
  const {
    filter,
    expectedVersion,
    actor,
    at = new Date(),
    mutate,
    reason,
  } = input;
  const { teamId, entityId } = validateMutationMetadata(input);
  const current = await input.model
    .findOne({ ...filter, version: expectedVersion })
    .session(session);
  if (current == null) throw new VersionConflictError();
  await input.precondition?.(session);
  const before = PipelineHistorySnapshotSchema.safeParse(
    pipelineSnapshotFromDocument(current),
  );
  if (!before.success) throw new PipelineValidationError(['history']);
  const after = PipelineHistorySnapshotSchema.safeParse(
    mutate(structuredClone(before.data)),
  );
  if (!after.success) throw new PipelineValidationError(['history']);
  const updated = await input.model.findOneAndUpdate(
    { ...filter, version: expectedVersion },
    pipelineUpdate(after.data, at, entityId),
    { new: true, runValidators: true, session },
  );
  if (updated == null) throw new VersionConflictError();
  await insertVersionHistoryRecord(
    {
      team: teamId,
      entityKind: 'pipeline',
      entityId,
      version: expectedVersion + 1,
      actor,
      at,
      before: before.data,
      after: after.data,
      reason,
    },
    session,
  );
  return updated;
};

export function applyVersionedMutationInSession(
  input: ApplyFleetVersionedMutationInput,
  session: mongoose.ClientSession,
): Promise<mongoose.HydratedDocument<IFleetConfig>>;
export function applyVersionedMutationInSession(
  input: ApplyPipelineVersionedMutationInput,
  session: mongoose.ClientSession,
): Promise<mongoose.HydratedDocument<IPipeline>>;
export async function applyVersionedMutationInSession(
  input: ApplyVersionedMutationInput,
  session: mongoose.ClientSession,
): Promise<VersionedDocument> {
  return isFleetMutation(input)
    ? applyFleetMutationInSession(input, session)
    : applyPipelineMutationInSession(input, session);
}

export function applyVersionedMutation(
  input: ApplyFleetVersionedMutationInput,
): Promise<mongoose.HydratedDocument<IFleetConfig>>;
export function applyVersionedMutation(
  input: ApplyPipelineVersionedMutationInput,
): Promise<mongoose.HydratedDocument<IPipeline>>;
export async function applyVersionedMutation(
  input: ApplyVersionedMutationInput,
): Promise<VersionedDocument> {
  const { model, expectedVersion, actor } = input;
  const { teamId, entityId, entityKind } = validateMutationMetadata(input);

  return withSpan('version_history.apply_mutation', async span => {
    setBusinessContext({
      teamId,
      userId: actor.userId,
      email: actor.email,
    });
    span.setAttributes({
      'hyperdx.version_history.entity_kind': entityKind,
      'hyperdx.version_history.entity_id': entityId,
      'hyperdx.version_history.expected_version': expectedVersion,
    });

    const session = await model.db.startSession();
    try {
      let updated: VersionedDocument | null = null;
      try {
        await session.withTransaction(
          async () => {
            updated = isFleetMutation(input)
              ? await applyVersionedMutationInSession(input, session)
              : await applyVersionedMutationInSession(input, session);
          },
          {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
          },
        );
        if (updated == null) {
          throw new VersionConflictError();
        }
        recordVersionedMutationOutcome(entityKind, 'success');
        span.setAttribute(
          'hyperdx.version_history.result_version',
          expectedVersion + 1,
        );
        return updated;
      } catch (error) {
        recordVersionedMutationOutcome(entityKind, mutationOutcome(error));
        throw error;
      }
    } finally {
      await session.endSession();
    }
  });
}
