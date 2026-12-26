import type { CollectorConfig, CollectorWriter } from '@/pipelines/baseline';
import type { QueueRole } from '@/pipelines/queuePolicy';
import { remoteQueuePolicyFor } from '@/pipelines/queuePolicyConfig';

const writerTeamId = /^[a-f0-9]{24}$/u;
const exporters = [
  { id: 'clickhouse', path: 'clickhouse' },
  { id: 'clickhouse/rrweb', path: 'rrweb' },
] as const;

const isolateManagedWriterMetrics = (config: CollectorConfig) => {
  const scrapeConfigs = config.receivers.prometheus?.config?.scrape_configs;
  if (!Array.isArray(scrapeConfigs) || scrapeConfigs.length !== 1) {
    throw new Error('Managed writer self-metrics scrape is unavailable');
  }
  scrapeConfigs[0].static_configs = [{ targets: ['0.0.0.0:8888'] }];
  delete config.exporters?.prometheusremotewrite;
  delete config.service.pipelines['metrics/promql'];
};

export const applyManagedWriterBoundary = (
  config: CollectorConfig,
  writer: CollectorWriter,
  role: QueueRole,
) => {
  if (!writerTeamId.test(writer.teamId)) {
    throw new Error('Managed writer queue requires a safe team identity');
  }
  isolateManagedWriterMetrics(config);
  const policy = remoteQueuePolicyFor('clickhouse');
  const extensionIds: string[] = [];
  for (const exporterIdentity of exporters) {
    const exporter = config.exporters?.[exporterIdentity.id];
    if (exporter == null) {
      throw new Error(
        `Managed writer exporter missing: ${exporterIdentity.id}`,
      );
    }
    const extensionId =
      `file_storage/clicksec-writer-${role}-${writer.teamId}-` +
      exporterIdentity.path;
    config.extensions = {
      ...config.extensions,
      [extensionId]: {
        create_directory: true,
        directory:
          `/var/lib/clicksec/queues/${role}/${writer.teamId}/baseline/` +
          exporterIdentity.path,
        directory_permissions: '0700',
        fsync: true,
        recreate: false,
        timeout: '5s',
      },
    };
    exporter.timeout = policy.timeout;
    exporter.retry_on_failure = {
      enabled: policy.retry.enabled,
      initial_interval: policy.retry.initialInterval,
      max_interval: policy.retry.maxInterval,
      max_elapsed_time: policy.retry.maxElapsedTime,
      multiplier: policy.retry.multiplier,
    };
    exporter.sending_queue = {
      enabled: policy.sendingQueue.enabled,
      sizer: policy.sendingQueue.sizer,
      queue_size: policy.sendingQueue.queueSize,
      num_consumers: policy.sendingQueue.numConsumers,
      block_on_overflow: policy.sendingQueue.blockOnOverflow,
      storage: extensionId,
      // One queued item per request. Since 0.167.0 this exporter batches unless
      // told not to.
      batch: { enabled: false },
    };
    extensionIds.push(extensionId);
  }
  config.service.extensions = [
    ...new Set([...config.service.extensions, ...extensionIds]),
  ].sort();
};
