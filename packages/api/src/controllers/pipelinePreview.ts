import { getPipeline } from '@/controllers/pipelines';
import { compileCollectorConfig } from '@/pipelines/compiler';
import {
  dispatchPreviewJob,
  parsePreviewRequest,
  type PreviewRunnerResult,
} from '@/pipelines/preview';
import type { PipelineDefinition } from '@/pipelines/schema';

export type PipelinePreviewResponse = PreviewRunnerResult & {
  definitionHash: string;
};

export const previewPipelineDefinition = async (
  definition: PipelineDefinition,
  pipelineId: string,
  input: unknown,
): Promise<PipelinePreviewResponse> => {
  const request = parsePreviewRequest(input);
  const compiled = compileCollectorConfig({
    team: null,
    flags: {
      isAllInOneImage: false,
      isLocalAppMode: false,
      isDev: false,
      ingestionApiKey: '',
      isPromqlEnabled: false,
      enableDatadogReceiver: false,
      targetRole: definition.target.role,
    },
    pipelines: [{ id: pipelineId, definition }],
    mode: 'preview',
  });
  const result = await dispatchPreviewJob({
    schemaVersion: request.schemaVersion,
    definitionHash: compiled.meta.definitionHash,
    config: compiled.config,
    fixtures: request.fixtures,
  });
  return { ...result, definitionHash: compiled.meta.definitionHash };
};

export const previewPipeline = async (
  team: string,
  pipelineId: string,
  input: unknown,
): Promise<PipelinePreviewResponse | null> => {
  const request = parsePreviewRequest(input);
  const pipeline = await getPipeline(team, pipelineId);
  if (pipeline == null) return null;
  const {
    id,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    ...definition
  } = pipeline;
  return previewPipelineDefinition(definition, id, request);
};
