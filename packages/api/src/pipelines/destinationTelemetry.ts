import type { CollectorRuntimeConfig } from '@/pipelines/compilerConfig';
import {
  destinationRuntimeIdentity,
  destinationRuntimeProvenance,
} from '@/pipelines/destinationRuntimeIdentity';

export function addDestinationTelemetry(
  config: CollectorRuntimeConfig,
  input: Parameters<typeof destinationRuntimeProvenance>[0],
  physicalRuntimeId?: string,
) {
  const scrape = config.receivers.prometheus?.config?.scrape_configs?.[0];
  if (scrape == null) return;
  const existing = Array.isArray(scrape.metric_relabel_configs)
    ? scrape.metric_relabel_configs
    : [];
  const runtimeId =
    physicalRuntimeId ?? destinationRuntimeIdentity(input).runtimeId;
  scrape.metric_relabel_configs = [
    ...existing,
    ...Object.entries({
      ...destinationRuntimeProvenance(input),
      clicksec_runtime_id: runtimeId,
    }).map(([target_label, replacement]) => ({
      action: 'replace',
      source_labels: ['exporter'],
      regex: runtimeId,
      replacement,
      target_label,
    })),
  ];
}
