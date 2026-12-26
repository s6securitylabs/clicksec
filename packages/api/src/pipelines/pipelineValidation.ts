import {
  pipelineSourceSignal as sharedPipelineSourceSignal,
  type PipelineStructureShape,
  SOURCE_PLATFORM_CONSTRAINTS,
  validatePipelineStructure,
} from '@hyperdx/common-utils/dist/clicksec/pipelineStructure';
import { z } from 'zod';

import type { PipelineDestination } from '@/pipelines/destinations';

type PipelineSourceShape = Readonly<{ name: string; kind: string }>;
type PipelineShape = Readonly<{
  enabled: boolean;
  sources: PipelineSourceShape[];
  processors: ReadonlyArray<Readonly<{ preset: string }>>;
  routes: ReadonlyArray<Readonly<{ from: string; to: string }>>;
  destinations: PipelineDestination[];
}>;

/**
 * Re-exported so existing API callers keep their import path while the single
 * definition lives in `@hyperdx/common-utils` alongside the authoring UI.
 */
export const SourcePlatformConstraints = SOURCE_PLATFORM_CONSTRAINTS;
export const pipelineSourceSignal = sharedPipelineSourceSignal;

export const validatePipelineDefinition = (
  definition: PipelineShape,
  context: z.RefinementCtx,
  maxDocumentBytes: number,
) => {
  for (const issue of validatePipelineStructure(
    definition as PipelineStructureShape,
  )) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [...issue.path],
      message: issue.message,
      params: { clicksecCode: issue.code, recovery: issue.recovery },
    });
  }

  // Document size depends on the serialized server representation, so it stays
  // here rather than in the shared structural rules.
  if (
    Buffer.byteLength(JSON.stringify(definition), 'utf8') > maxDocumentBytes
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [],
      message: 'Pipeline definition exceeds 64 KiB',
    });
  }
};
