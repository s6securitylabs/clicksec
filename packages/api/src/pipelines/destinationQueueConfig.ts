import type { CollectorRuntimeConfig } from '@/pipelines/compilerConfig';
import type { PipelineDestination } from '@/pipelines/destinations';
import {
  isRemoteQueueDestination,
  type QueueRole,
  queueStorageIdentity,
  remoteQueuePolicyFor,
} from '@/pipelines/queuePolicy';

/** Only the lifecycle owner waits for a terminal exporter receipt. */
export function configureDestinationQueue(input: {
  role: QueueRole;
  pipelineId: string;
  destination: PipelineDestination;
  group?: 'nonlogs';
  terminalResult: boolean;
  config: CollectorRuntimeConfig;
  exporterConfig: Record<string, unknown>;
}) {
  const { destination, config, exporterConfig } = input;
  if (!isRemoteQueueDestination(destination)) return;
  const policy = remoteQueuePolicyFor(destination.kind);
  exporterConfig.timeout = policy.timeout;
  exporterConfig.retry_on_failure = {
    enabled: policy.retry.enabled,
    initial_interval: policy.retry.initialInterval,
    max_interval: policy.retry.maxInterval,
    max_elapsed_time: policy.retry.maxElapsedTime,
    multiplier: policy.retry.multiplier,
  };
  const queue: Record<string, unknown> = {
    enabled: policy.sendingQueue.enabled,
    sizer: policy.sendingQueue.sizer,
    queue_size: policy.sendingQueue.queueSize,
    num_consumers: policy.sendingQueue.numConsumers,
    block_on_overflow: policy.sendingQueue.blockOnOverflow,
  };
  // One receipt per request. Since 0.167.0 the ClickHouse exporter merges requests
  // into batches unless told not to.
  if (destination.kind === 'clickhouse') queue.batch = { enabled: false };
  if (input.terminalResult) {
    queue.wait_for_result = true;
  } else {
    const storage = queueStorageIdentity({
      role: input.role,
      pipelineId: input.pipelineId,
      destinationId: destination.destinationId,
      group: input.group,
    });
    config.extensions = {
      ...config.extensions,
      [storage.extensionId]: {
        create_directory: true,
        directory: storage.directory,
        directory_permissions: '0700',
        fsync: true,
        recreate: false,
        timeout: '5s',
      },
    };
    config.service.extensions = [
      ...new Set([...config.service.extensions, storage.extensionId]),
    ].sort();
    queue.storage = storage.extensionId;
  }
  exporterConfig.sending_queue = queue;
}
