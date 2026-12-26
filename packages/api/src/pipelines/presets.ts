import {
  FIXED_PROCESSOR_PRESETS,
  type FixedProcessorPreset,
  type PipelineProcessor,
} from '@hyperdx/common-utils/dist/clicksec/pipelineProcessors';
import { isSelectedSecurityMapping } from '@hyperdx/common-utils/dist/clicksec/securityMappings';

import {
  type NormalizationPresetName,
  processorConfigForNormalizationPreset,
} from '@/pipelines/presets/normalization';
import { isOcsfPreset, OCSF_CONFIGS } from '@/pipelines/presets/ocsf';
import { isParsingPreset, PARSING_CONFIGS } from '@/pipelines/presets/parsing';
import {
  isParameterisedProcessor,
  processorComponentId,
  renderParameterisedProcessor,
} from '@/pipelines/presets/processing';
import { SELECTED_MAPPING_CONFIGS } from '@/pipelines/presets/selectedMappings';

/** Parameterless presets. Parameterised processors are typed separately. */
export const PROCESSOR_PRESET_NAMES = FIXED_PROCESSOR_PRESETS;

export type ProcessorPresetName = FixedProcessorPreset;

const normalizationProcessorId = (
  pipelineId: string,
  preset: NormalizationPresetName,
) => `transform/pipe-${pipelineId}-${preset.replaceAll('/', '-')}`;

/**
 * Renders the authored processor list. `batch-memory` always brackets the
 * pipeline (memory limiter first, batch last) wherever it appears; every other
 * processor keeps its authored position, because that is execution order.
 */
export const renderProcessorPresets = (
  pipelineId: string,
  presets: ReadonlyArray<PipelineProcessor>,
  sourceKind: string,
) => {
  const hasBatchMemory = presets.some(
    ({ preset }) => preset === 'batch-memory',
  );
  const processorIds = hasBatchMemory ? ['memory_limiter'] : [];
  const processors = new Map<string, unknown>();

  presets.forEach((processor, index) => {
    if (processor.preset === 'batch-memory') return;
    if (isParameterisedProcessor(processor)) {
      const processorId = processorComponentId(pipelineId, index, processor);
      processorIds.push(processorId);
      processors.set(
        processorId,
        renderParameterisedProcessor(pipelineId, processor),
      );
      return;
    }
    const preset = processor.preset;
    if (
      isParsingPreset(preset) ||
      isOcsfPreset(preset) ||
      isSelectedSecurityMapping(preset)
    ) {
      const processorId = `transform/pipe-${pipelineId}-${preset.replaceAll('/', '-')}`;
      if (!processorIds.includes(processorId)) {
        processorIds.push(processorId);
        processors.set(
          processorId,
          isParsingPreset(preset)
            ? Reflect.get(PARSING_CONFIGS, preset)
            : isOcsfPreset(preset)
              ? Reflect.get(OCSF_CONFIGS, preset)
              : Reflect.get(SELECTED_MAPPING_CONFIGS, preset),
        );
      }
      return;
    }
    const processorId = normalizationProcessorId(pipelineId, preset);
    if (processorIds.includes(processorId)) return;
    processorIds.push(processorId);
    processors.set(
      processorId,
      processorConfigForNormalizationPreset(preset, sourceKind),
    );
  });

  if (hasBatchMemory) processorIds.push('batch');
  return { processorIds, processors: Object.fromEntries(processors) };
};
