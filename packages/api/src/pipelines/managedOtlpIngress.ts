import type {
  CollectorConfig,
  CollectorServicePipeline,
} from '@/pipelines/baseline';
import type { PipelineDefinition, PipelineSignal } from '@/pipelines/schema';

const OTLP_RECEIVER = 'otlp/hyperdx';

const withoutManagedOtlpReceiver = (
  pipeline: CollectorServicePipeline,
): CollectorServicePipeline => {
  if (!pipeline.receivers.includes(OTLP_RECEIVER)) return pipeline;
  const receivers = pipeline.receivers.filter(id => id !== OTLP_RECEIVER);
  return {
    ...pipeline,
    receivers: receivers.length === 0 ? ['nop'] : receivers,
  };
};

export class ManagedOtlpIngressConflictError extends Error {
  readonly code = 'managed-otlp-signal-conflict';
  readonly recovery =
    'Keep one enabled managed definition per OTLP signal for this role. Combine its destinations in that definition, or disable the competing definition. OTLP source names do not identify separate senders.';

  constructor(signal: PipelineSignal, owners: string[]) {
    super(
      `Managed OTLP ${signal} ingress has multiple owners: ${owners.join(', ')}`,
    );
    this.name = 'ManagedOtlpIngressConflictError';
  }
}

/**
 * Called with selected definitions before rendering managed pipelines. Only
 * routed, enabled destinations claim a signal; all other baseline ingress
 * remains intact. This does not validate subsequent custom config merges.
 */
export const applyManagedOtlpIngressOwnership = (
  config: CollectorConfig,
  selected: ReadonlyArray<{ id: string; definition: PipelineDefinition }>,
) => {
  const owners = new Map<PipelineSignal, string>();
  for (const { id, definition } of selected) {
    const claimed = new Set<PipelineSignal>();
    for (const route of definition.routes) {
      const source = definition.sources.find(
        candidate => candidate.name === route.from,
      );
      const destination = definition.destinations.find(
        candidate => candidate.name === route.to,
      );
      if (source?.kind !== 'otlp' || destination?.enabled !== true) continue;
      for (const signal of destination.signals) claimed.add(signal);
    }
    for (const signal of claimed) {
      const previous = owners.get(signal);
      if (previous != null) {
        throw new ManagedOtlpIngressConflictError(signal, [previous, id]);
      }
      owners.set(signal, id);
    }
  }

  // Validate all ownership before changing the baseline. Preserve connector
  // topology and non-OTLP receivers, including Prometheus and Datadog.
  for (const signal of owners.keys()) {
    switch (signal) {
      case 'logs':
        config.service.pipelines['logs/in'] = withoutManagedOtlpReceiver(
          config.service.pipelines['logs/in'],
        );
        break;
      case 'metrics': {
        config.service.pipelines.metrics = withoutManagedOtlpReceiver(
          config.service.pipelines.metrics,
        );
        const promql = config.service.pipelines['metrics/promql'];
        if (promql != null) {
          config.service.pipelines['metrics/promql'] =
            withoutManagedOtlpReceiver(promql);
        }
        break;
      }
      case 'traces':
        config.service.pipelines.traces = withoutManagedOtlpReceiver(
          config.service.pipelines.traces,
        );
        break;
    }
  }
};
