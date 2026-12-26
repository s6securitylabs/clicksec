import mongoose from 'mongoose';

import { authorizeBacklogChange } from '@/lifecycle/pipelineLifecycleMutationService';
import { PipelineModel } from '@/models/pipeline';
import {
  applyVersionedMutation,
  isPipelineTombstone,
  VersionConflictError,
  type VersionHistoryActor,
} from '@/models/versionHistory';
import { assertNoNewLakeFirehose } from '@/pipelines/lakeFirehoseAvailability';
import {
  assertQueuePreservingPipelineMutation,
  PipelineDrainRequiredError,
} from '@/pipelines/queueLifecycleService';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { teamIdOf } from '@/storage/core';
import { getVersion, listVersions } from '@/storage/versions';

import { serializePipeline } from './pipelines';

const validObjectId = (id: string) => mongoose.Types.ObjectId.isValid(id);

export const rollbackPipeline = async (
  team: string,
  id: string,
  input: Readonly<{
    expectedVersion: number;
    targetVersion: number;
    reason?: string;
  }>,
  actor: VersionHistoryActor,
  at = new Date(),
) => {
  if (!validObjectId(id)) return null;
  const current = await PipelineModel.findOne({ _id: id, team });
  if (current == null) return null;
  const target = await getVersion(
    teamIdOf(team),
    { kind: 'pipeline', id },
    input.targetVersion,
  );
  if (target == null || isPipelineTombstone(target.after)) {
    return null;
  }
  if (current.tombstonedAt != null)
    throw new PipelineDrainRequiredError('deleted');
  const targetDefinition = parsePipelineDefinition(
    { ...target.after, version: input.expectedVersion },
    id,
  );
  const before = await serializePipeline(current);
  // The rules below must judge the same version that the rollback replaces.
  if (before.version !== input.expectedVersion)
    throw new VersionConflictError();
  assertNoNewLakeFirehose(before, targetDefinition);
  let backlog: Awaited<ReturnType<typeof authorizeBacklogChange>> = {};
  try {
    assertQueuePreservingPipelineMutation(before, targetDefinition);
  } catch (error) {
    if (!(error instanceof PipelineDrainRequiredError)) throw error;
    backlog = await authorizeBacklogChange({
      teamId: team,
      pipelineId: id,
      kind: 'rollback',
      before,
      after: targetDefinition,
      actor,
      reason: input.reason,
      now: at,
    });
  }
  const restored = await applyVersionedMutation({
    model: PipelineModel,
    filter: { _id: id, team },
    expectedVersion: input.expectedVersion,
    actor,
    at,
    mutate: () => structuredClone(target.after),
    precondition: backlog.precondition,
    reason: input.reason,
  });
  return serializePipeline(restored);
};

export const listPipelineHistory = async (team: string, id: string) => {
  if (!validObjectId(id)) return null;
  if ((await PipelineModel.exists({ _id: id, team })) == null) return null;
  return listVersions(teamIdOf(team), { kind: 'pipeline', id });
};
