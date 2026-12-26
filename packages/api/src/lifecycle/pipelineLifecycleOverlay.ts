import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import type { PipelineCompilerInput } from '@/pipelines/compiler';
import type { PipelineDefinition } from '@/pipelines/schema';

export const overlayLifecycleCandidatePipelines = async (
  teamId: string,
  role: 'edge' | 'gateway',
  current: PipelineCompilerInput[],
): Promise<PipelineCompilerInput[]> => {
  if (role !== 'gateway') return current;
  const operations = await PipelineLifecycleOperationModel.find({
    team: teamId,
    active: true,
    state: 'applying',
  }).sort({ createdAt: 1 });
  const replacements = new Map<string, PipelineDefinition>();
  const removals = new Set<string>();
  for (const operation of operations) {
    const pipelineId = operation.pipeline.toString();
    const candidate = operation.mutation?.candidate;
    if (
      operation.mutation?.kind === 'delete' ||
      candidate?.enabled === false ||
      candidate?.target.role !== role
    ) {
      removals.add(pipelineId);
      continue;
    }
    if (
      candidate == null ||
      !candidate.enabled ||
      candidate.target.role !== role
    ) {
      continue;
    }
    replacements.set(pipelineId, {
      ...structuredClone(candidate),
      version: operation.expectedPipelineVersion + 1,
    });
  }
  return current
    .filter(input => !removals.has(input.id))
    .map(input => ({
      ...input,
      definition: replacements.get(input.id) ?? input.definition,
    }));
};
