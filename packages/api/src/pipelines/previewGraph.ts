import {
  type CollectorRuntimeConfig,
  PREVIEW_BATCH_CONFIG,
  PREVIEW_CAPTURE_ENDPOINT,
  PREVIEW_EXPORTER_ID,
  PREVIEW_INGRESS_ENDPOINT,
  PREVIEW_MEMORY_LIMITER_CONFIG,
  PREVIEW_RECEIVER_ID,
  PREVIEW_SERVICE_PIPELINE_ID,
  stableSerialize,
} from '@/pipelines/compilerConfig';
import { PipelinePreviewError } from '@/pipelines/errors';
import { NORMALIZATION_PRESET_CATALOG } from '@/pipelines/presets/normalization';
import { OCSF_CONFIGS } from '@/pipelines/presets/ocsf';
import { PARSING_CONFIGS } from '@/pipelines/presets/parsing';
import { admitRenderedProcessor } from '@/pipelines/presets/processing';
import { SELECTED_MAPPING_CONFIGS } from '@/pipelines/presets/selectedMappings';

const allowedTransformConfigs = new Set([
  ...Object.values(SELECTED_MAPPING_CONFIGS).map(stableSerialize),
  ...Object.values(PARSING_CONFIGS).map(stableSerialize),
  ...Object.values(OCSF_CONFIGS).map(stableSerialize),
  stableSerialize(NORMALIZATION_PRESET_CATALOG['semconv/syslog'].ottl),
  ...Object.values(NORMALIZATION_PRESET_CATALOG['ecs/base-v1'].ottl).map(
    stableSerialize,
  ),
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const exactKeys = (value: Record<string, unknown>, expected: string[]) =>
  stableSerialize(Object.keys(value).sort()) ===
  stableSerialize([...expected].sort());

const invalidGraph = (): never => {
  throw new PipelinePreviewError(
    'unsupported_component',
    'Preview runner component graph is not allowlisted',
  );
};

const assertProcessorGraph = (
  processors: Record<string, unknown>,
  processorIds: unknown,
): void => {
  if (!Array.isArray(processorIds)) return invalidGraph();
  const ids = processorIds.filter(
    (value): value is string => typeof value === 'string',
  );
  if (ids.length !== processorIds.length || new Set(ids).size !== ids.length) {
    invalidGraph();
  }
  if (!exactKeys(processors, ids)) invalidGraph();
  for (const id of ids) {
    const config = Reflect.get(processors, id);
    if (id === 'memory_limiter') {
      if (
        stableSerialize(config) !==
        stableSerialize(PREVIEW_MEMORY_LIMITER_CONFIG)
      ) {
        invalidGraph();
      }
    } else if (id === 'batch') {
      if (stableSerialize(config) !== stableSerialize(PREVIEW_BATCH_CONFIG)) {
        invalidGraph();
      }
    } else if (
      /^transform\/pipe-[a-z0-9-]{1,64}-(semconv-syslog|ecs-base-v1|parse-(json|auth-json|network-json)-v1|ocsf-(auth-json|network-json)-v1|security-(cloudtrail-console|suricata-verdict|suricata-dns)-v1)$/.test(
        id,
      )
    ) {
      if (!allowedTransformConfigs.has(stableSerialize(config))) invalidGraph();
    } else if (!admitRenderedProcessor(id, config)) {
      invalidGraph();
    }
  }
};

export function assertRunnerGraph(
  config: unknown,
): asserts config is CollectorRuntimeConfig {
  if (!isRecord(config)) return invalidGraph();
  if (
    !exactKeys(config, [
      'extensions',
      'receivers',
      'processors',
      'exporters',
      'service',
    ])
  ) {
    return invalidGraph();
  }
  const { extensions, receivers, processors, exporters, service } = config;
  if (
    !isRecord(extensions) ||
    !exactKeys(extensions, []) ||
    !isRecord(receivers) ||
    stableSerialize(receivers) !==
      stableSerialize({
        [PREVIEW_RECEIVER_ID]: {
          protocols: { http: { endpoint: PREVIEW_INGRESS_ENDPOINT } },
        },
      }) ||
    !isRecord(exporters) ||
    stableSerialize(exporters) !==
      stableSerialize({
        [PREVIEW_EXPORTER_ID]: {
          compression: 'none',
          encoding: 'json',
          endpoint: PREVIEW_CAPTURE_ENDPOINT,
          retry_on_failure: { enabled: false },
          timeout: '1s',
        },
      }) ||
    !isRecord(processors) ||
    !isRecord(service) ||
    !exactKeys(service, ['extensions', 'pipelines']) ||
    !Array.isArray(service.extensions) ||
    service.extensions.length !== 0 ||
    !isRecord(service.pipelines) ||
    !exactKeys(service.pipelines, [PREVIEW_SERVICE_PIPELINE_ID])
  ) {
    return invalidGraph();
  }
  const pipeline = Reflect.get(service.pipelines, PREVIEW_SERVICE_PIPELINE_ID);
  if (
    !isRecord(pipeline) ||
    !exactKeys(pipeline, ['receivers', 'processors', 'exporters']) ||
    stableSerialize(pipeline.receivers) !==
      stableSerialize([PREVIEW_RECEIVER_ID]) ||
    stableSerialize(pipeline.exporters) !==
      stableSerialize([PREVIEW_EXPORTER_ID])
  ) {
    return invalidGraph();
  }
  assertProcessorGraph(processors, pipeline.processors);
  if (stableSerialize(config).includes('${')) invalidGraph();
}
