import mongoose from 'mongoose';

import { authorizeBacklogChange } from '@/lifecycle/pipelineLifecycleMutationService';
import { type IPipeline, PipelineModel } from '@/models/pipeline';
import {
  applyVersionedMutation,
  insertVersionHistoryRecord,
  type PipelineHistorySnapshot,
  VersionConflictError,
  type VersionHistoryActor,
} from '@/models/versionHistory';
import { PipelineValidationError } from '@/pipelines/errors';
import { assertNoNewLakeFirehose } from '@/pipelines/lakeFirehoseAvailability';
import {
  assertQueuePreservingPipelineMutation,
  PipelineDrainRequiredError,
} from '@/pipelines/queueLifecycleService';
import {
  parsePipelineDefinition,
  type PipelineDefinition,
} from '@/pipelines/schema';
import { evaluationPreviewEnabled } from '@/services/evaluationPreview';
import {
  assertSupportedCollection,
  collectionConflictMessage,
  singleNodeCollectionEnabled,
} from '@/services/singleNodeCollection';
import { BaseError, StatusCode } from '@/utils/errors';
import { isDuplicateKeyError } from '@/utils/errors';

export const MAX_PIPELINES_PER_TEAM = 16;

export type PipelineResponse = PipelineDefinition & {
  id: string;
  createdAt: string;
  updatedAt: string;
};

type PipelineDocument = mongoose.HydratedDocument<IPipeline>;

const definitionFromDocument = (
  pipeline: PipelineDocument,
): PipelineDefinition => {
  const plain = pipeline.toObject();
  return parsePipelineDefinition(
    {
      schemaVersion: plain.schemaVersion,
      version: plain.version,
      name: plain.name,
      enabled: plain.enabled,
      target: plain.target,
      sources: plain.sources,
      processors: plain.processors,
      routes: plain.routes,
      destinations: plain.destinations,
    },
    pipeline._id.toString(),
  );
};

const historySnapshot = (
  definition: PipelineDefinition,
): PipelineHistorySnapshot => {
  const { version: _version, ...snapshot } = definition;
  return snapshot;
};

const assertEvaluationDraft = (definition: PipelineDefinition) => {
  if (singleNodeCollectionEnabled() && definition.enabled) {
    assertSupportedCollection(definition);
    return;
  }
  if (
    evaluationPreviewEnabled() &&
    (definition.enabled || definition.target.role !== 'edge')
  )
    throw new PipelineValidationError(['enabled', 'target.role']);
};

const persistStructuralMigration = async (
  pipeline: PipelineDocument,
  definition: PipelineDefinition,
) => {
  if (
    pipeline.destinations.every(
      destination => destination.destinationId != null,
    )
  ) {
    return;
  }
  await PipelineModel.updateOne(
    {
      _id: pipeline._id,
      team: pipeline.team,
      'destinations.destinationId': { $exists: false },
    },
    { $set: { destinations: definition.destinations } },
    { timestamps: false },
  );
};

export const serializePipeline = async (
  pipeline: PipelineDocument,
): Promise<PipelineResponse> => {
  const definition = definitionFromDocument(pipeline);
  await persistStructuralMigration(pipeline, definition);
  return {
    id: pipeline._id.toString(),
    ...definition,
    createdAt: pipeline.createdAt.toISOString(),
    updatedAt: pipeline.updatedAt.toISOString(),
  };
};

const validObjectId = (id: string) => mongoose.Types.ObjectId.isValid(id);

const translateWriteError = (error: unknown): never => {
  if (isDuplicateKeyError(error)) {
    if (
      (error as { keyPattern?: Record<string, number> }).keyPattern?.[
        'target.role'
      ] === 1
    ) {
      throw new BaseError(
        collectionConflictMessage,
        StatusCode.CONFLICT,
        true,
        collectionConflictMessage,
      );
    }
    throw new PipelineValidationError(['name']);
  }
  throw error;
};

export const createPipeline = async (
  team: string,
  input: unknown,
  actor: VersionHistoryActor,
  at = new Date(),
): Promise<PipelineResponse> => {
  const id = new mongoose.Types.ObjectId();
  const definition = parsePipelineDefinition(input, id.toString());
  assertEvaluationDraft(definition);
  if (definition.version !== 1) {
    throw new PipelineValidationError(['version']);
  }
  assertNoNewLakeFirehose(null, definition);
  const session = await PipelineModel.db.startSession();
  let pipeline: PipelineDocument | undefined;
  try {
    if (singleNodeCollectionEnabled() && definition.enabled)
      await PipelineModel.init();
    await session.withTransaction(
      async () => {
        const count = await PipelineModel.countDocuments({
          team,
          tombstonedAt: { $exists: false },
        }).session(session);
        if (count >= MAX_PIPELINES_PER_TEAM) {
          throw new PipelineValidationError(['team']);
        }
        [pipeline] = await PipelineModel.create(
          [
            {
              _id: id,
              team,
              ...definition,
              ...(evaluationPreviewEnabled()
                ? { evaluationPreviewDraft: true }
                : {}),
            },
          ],
          { session },
        );
        await insertVersionHistoryRecord(
          {
            team,
            entityKind: 'pipeline',
            entityId: id.toString(),
            version: 1,
            actor,
            at,
            before: { tombstone: true },
            after: historySnapshot(definition),
          },
          session,
        );
      },
      {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
      },
    );
  } catch (error) {
    return translateWriteError(error);
  } finally {
    await session.endSession();
  }
  if (pipeline == null) throw new Error('PipelineCreateFailed');
  return serializePipeline(pipeline);
};

export const listPipelines = async (
  team: string,
): Promise<PipelineResponse[]> => {
  const pipelines = await PipelineModel.find({
    team,
    tombstonedAt: { $exists: false },
  }).sort({ _id: 1 });
  return Promise.all(pipelines.map(serializePipeline));
};

export const getPipeline = async (
  team: string,
  id: string,
): Promise<PipelineResponse | null> => {
  if (!validObjectId(id)) return null;
  const pipeline = await PipelineModel.findOne({
    _id: id,
    team,
    tombstonedAt: { $exists: false },
  });
  return pipeline ? serializePipeline(pipeline) : null;
};

export const updatePipeline = async (
  team: string,
  id: string,
  input: unknown,
  actor: VersionHistoryActor,
  at = new Date(),
): Promise<PipelineResponse | null> => {
  if (!validObjectId(id)) return null;
  const definition = parsePipelineDefinition(input, id);
  assertEvaluationDraft(definition);
  if (singleNodeCollectionEnabled() && definition.enabled)
    await PipelineModel.init();
  const existing = await PipelineModel.findOne({
    _id: id,
    team,
    tombstonedAt: { $exists: false },
  });
  if (existing == null) return null;
  const existingResponse = await serializePipeline(existing);
  if (definition.version !== existingResponse.version) {
    throw new VersionConflictError();
  }
  assertNoNewLakeFirehose(existingResponse, definition);
  let backlog: Awaited<ReturnType<typeof authorizeBacklogChange>> = {};
  try {
    assertQueuePreservingPipelineMutation(existingResponse, definition);
  } catch (error) {
    if (!(error instanceof PipelineDrainRequiredError)) throw error;
    backlog = await authorizeBacklogChange({
      teamId: team,
      pipelineId: id,
      kind:
        existingResponse.enabled && !definition.enabled
          ? 'disable'
          : 'mutation',
      before: existingResponse,
      after: definition,
      actor,
      now: at,
    });
  }
  try {
    const pipeline = await applyVersionedMutation({
      model: PipelineModel,
      filter: { _id: id, team },
      expectedVersion: definition.version,
      actor,
      at,
      mutate: () => historySnapshot(definition),
      precondition: backlog.precondition,
    });
    return serializePipeline(pipeline);
  } catch (error) {
    return translateWriteError(error);
  }
};

export const deletePipeline = async (
  team: string,
  id: string,
  expectedVersion: number,
  actor: VersionHistoryActor,
  reason?: string,
  at = new Date(),
): Promise<boolean> => {
  if (!validObjectId(id)) return false;
  const existing = await PipelineModel.findOne({
    _id: id,
    team,
    tombstonedAt: { $exists: false },
  });
  if (existing == null) return false;
  const before = await serializePipeline(existing);
  // The rule below must judge the same version that the delete removes.
  if (before.version !== expectedVersion) throw new VersionConflictError();
  let backlog: Awaited<ReturnType<typeof authorizeBacklogChange>> = {};
  try {
    assertQueuePreservingPipelineMutation(before, null);
  } catch (error) {
    if (!(error instanceof PipelineDrainRequiredError)) throw error;
    backlog = await authorizeBacklogChange({
      teamId: team,
      pipelineId: id,
      kind: 'delete',
      before,
      after: null,
      actor,
      reason,
      now: at,
    });
  }
  await applyVersionedMutation({
    model: PipelineModel,
    filter: { _id: id, team },
    expectedVersion,
    actor,
    at,
    mutate: () => ({ tombstone: true }),
    precondition: backlog.precondition,
    reason,
  });
  return true;
};

export { listPipelineHistory, rollbackPipeline } from './pipelineHistory';
