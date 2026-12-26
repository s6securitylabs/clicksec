import type {
  CollectorConfig,
  CollectorServicePipeline,
} from '@/pipelines/baseline';

export const PREVIEW_RECEIVER_ID = 'otlp/clicksec-preview';
export const PREVIEW_EXPORTER_ID = 'otlphttp/clicksec-preview';
export const PREVIEW_SERVICE_PIPELINE_ID = 'logs/clicksec-preview';
export const PREVIEW_INGRESS_ENDPOINT = '127.0.0.1:14318';
export const PREVIEW_CAPTURE_ENDPOINT = 'http://127.0.0.1:14319';

export const PREVIEW_MEMORY_LIMITER_CONFIG = Object.freeze({
  check_interval: '1s',
  limit_mib: 128,
  spike_limit_mib: 32,
});
export const PREVIEW_BATCH_CONFIG = Object.freeze({
  send_batch_size: 1,
  send_batch_max_size: 1,
  timeout: '100ms',
});

type RenderedProcessors = {
  processorIds: string[];
  processors: Record<string, unknown>;
};

export type CollectorRuntimeConfig = Omit<CollectorConfig, 'service'> & {
  service: {
    extensions: string[];
    pipelines: Record<string, CollectorServicePipeline>;
  };
};

export const previewCollectorConfig = ({
  processorIds,
  processors,
}: RenderedProcessors): CollectorRuntimeConfig => {
  return {
    extensions: {},
    receivers: {
      [PREVIEW_RECEIVER_ID]: {
        protocols: { http: { endpoint: PREVIEW_INGRESS_ENDPOINT } },
      },
    },
    processors: {
      ...(processorIds.includes('memory_limiter')
        ? { memory_limiter: PREVIEW_MEMORY_LIMITER_CONFIG }
        : {}),
      ...processors,
      ...(processorIds.includes('batch')
        ? { batch: PREVIEW_BATCH_CONFIG }
        : {}),
    },
    exporters: {
      [PREVIEW_EXPORTER_ID]: {
        compression: 'none',
        encoding: 'json',
        endpoint: PREVIEW_CAPTURE_ENDPOINT,
        retry_on_failure: { enabled: false },
        timeout: '1s',
      },
    },
    service: {
      extensions: [],
      pipelines: {
        [PREVIEW_SERVICE_PIPELINE_ID]: {
          receivers: [PREVIEW_RECEIVER_ID],
          processors: processorIds,
          exporters: [PREVIEW_EXPORTER_ID],
        },
      },
    },
  };
};

export type RequiredComponents = {
  receivers: string[];
  processors: string[];
  exporters: string[];
  extensions: string[];
  connectors: string[];
};

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
};

export const stableSerialize = (value: unknown): string =>
  JSON.stringify(canonicalize(value));

const componentType = (componentId: string) => componentId.split('/')[0];
const sortedTypes = (componentIds: Iterable<string>) =>
  [...new Set([...componentIds].map(componentType))].sort();

export const deriveRequiredComponents = (
  config: CollectorRuntimeConfig,
): RequiredComponents => {
  const pipelineValues = Object.values(config.service.pipelines);
  const connectorIds = new Set(Object.keys(config.connectors ?? {}));
  return {
    receivers: sortedTypes([
      ...Object.keys(config.receivers),
      ...pipelineValues.flatMap(pipeline =>
        pipeline.receivers.filter(receiver => !connectorIds.has(receiver)),
      ),
    ]),
    processors: sortedTypes([
      ...Object.keys(config.processors ?? {}),
      ...pipelineValues.flatMap(pipeline => pipeline.processors ?? []),
    ]),
    exporters: sortedTypes([
      ...Object.keys(config.exporters ?? {}),
      ...pipelineValues.flatMap(pipeline =>
        pipeline.exporters.filter(exporter => !connectorIds.has(exporter)),
      ),
    ]),
    extensions: sortedTypes([
      ...Object.keys(config.extensions),
      ...config.service.extensions,
    ]),
    connectors: sortedTypes(connectorIds),
  };
};
