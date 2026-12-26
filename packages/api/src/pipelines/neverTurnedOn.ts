import type mongoose from 'mongoose';

import { PipelineModel } from '@/models/pipeline';
import { PipelineDrainRequiredError } from '@/pipelines/queueLifecycleService';
import { teamIdOf } from '@/storage/core';
import { countVersionsOff } from '@/storage/versions';

type PipelineAtVersion = Readonly<{
  teamId: string;
  pipelineId: string;
  version: number;
}>;

/**
 * Whether a pipeline's saved history proves it was never turned on, so no
 * collector can hold events for it.
 *
 * Being off now proves nothing. Every version from the first must have a
 * record, version 1 must be the record of its creation, and it must be off in
 * all of them. Creating, editing, rolling back, importing and the safe-change
 * workflow each write that record in the same transaction as the pipeline.
 * Pipelines older than the history have no version 1 record, so they never
 * qualify. The unique index on version means a matching count leaves no gaps.
 */
export const wasNeverTurnedOn = async (
  { teamId, pipelineId, version }: PipelineAtVersion,
  session: mongoose.ClientSession | null = null,
): Promise<boolean> => {
  const draft = await PipelineModel.exists({
    _id: pipelineId,
    team: teamId,
    version,
    enabled: false,
    tombstonedAt: { $exists: false },
  }).session(session);
  if (draft == null) return false;
  const versionsOff = await countVersionsOff(
    teamIdOf(teamId),
    pipelineId,
    version,
    session ?? undefined,
  );
  return versionsOff === version;
};

/**
 * Checks the proof again inside the transaction that makes the change. The
 * write only succeeds at this same version, and turning a pipeline on makes a
 * new version, so nobody can turn it on between the check and the write.
 */
export const requireNeverTurnedOn =
  (pipeline: PipelineAtVersion) =>
  async (session: mongoose.ClientSession): Promise<void> => {
    if (!(await wasNeverTurnedOn(pipeline, session)))
      throw new PipelineDrainRequiredError('has-been-on');
  };
