import {
  isParameterisedProcessorPreset,
  type ParameterisedProcessorPreset,
} from '@hyperdx/common-utils/dist/clicksec/pipelineProcessors';

import type {
  PipelineDefinition,
  PipelineProcessorShape,
} from '@/pipelines/types';

import { moveWithin, replaceAt } from './shared';

/**
 * Starting parameters for a newly added processor. They are deliberately
 * incomplete where a guess could drop or mask real data: the operator must
 * name the attribute or class, and the shared schema reports what is missing.
 */
const PROCESSOR_DEFAULTS: Record<
  ParameterisedProcessorPreset,
  PipelineProcessorShape
> = {
  'filter/drop': {
    preset: 'filter/drop',
    scope: 'record',
    attribute: '',
    values: [''],
  },
  'sample/probabilistic': {
    preset: 'sample/probabilistic',
    percentage: 10,
    keyAttribute: '',
  },
  'redact/sensitive': {
    preset: 'redact/sensitive',
    attributeKeys: [],
    valueClasses: [],
  },
  'enrich/static': {
    preset: 'enrich/static',
    attributes: [{ key: '', value: '' }],
  },
};

export const addProcessor = (
  definition: PipelineDefinition,
  preset: string,
): PipelineDefinition => {
  // A parameterised processor may repeat (two filters on different
  // attributes); a fixed preset is idempotent, so a second copy is refused.
  if (isParameterisedProcessorPreset(preset)) {
    return {
      ...definition,
      processors: [
        ...definition.processors,
        structuredClone(PROCESSOR_DEFAULTS[preset]),
      ],
    };
  }
  return definition.processors.some(processor => processor.preset === preset)
    ? definition
    : { ...definition, processors: [...definition.processors, { preset }] };
};

export const updateProcessor = (
  definition: PipelineDefinition,
  index: number,
  patch: Record<string, unknown>,
): PipelineDefinition => {
  const existing = definition.processors[index];
  if (existing == null) return definition;
  // The preset is the processor's type; changing it is remove-and-add.
  if ('preset' in patch && patch.preset !== existing.preset) return definition;
  return {
    ...definition,
    processors: replaceAt(definition.processors, index, {
      ...existing,
      ...patch,
    }),
  };
};

export const removeProcessor = (
  definition: PipelineDefinition,
  index: number,
): PipelineDefinition => ({
  ...definition,
  processors: definition.processors.filter((_, position) => position !== index),
});

export const moveProcessor = (
  definition: PipelineDefinition,
  index: number,
  offset: number,
): PipelineDefinition => {
  const processors = moveWithin(definition.processors, index, offset);
  return processors == null ? definition : { ...definition, processors };
};
