import type { CollectorConfig } from '@/pipelines/baseline';
import { applyOldLogPath, MAX_DAYS_PER_INSERT } from '@/pipelines/oldLogs';

export const STANDARD_QUEUE_STORAGE = 'file_storage/standard';
/** Logs, traces and metrics each get a queue of this size. It holds a normal hour
 * of a busy installation, about 600,000 logs. */
export const STANDARD_QUEUE_CAPACITY_BYTES = 1024 * 1024 * 1024;
/** For session logs and old logs, so that all queues together fit a small disk. */
export const SMALL_QUEUE_CAPACITY_BYTES = 64 * 1024 * 1024;

/** Standard ClickHouse ingress acknowledges durable admission, not a volatile
 * batch. Each exporter/signal has a separate byte-bounded persistent queue. */
export const applyStandardDurability = (config: CollectorConfig): void => {
  config.extensions[STANDARD_QUEUE_STORAGE] = {
    create_directory: true,
    directory:
      '/var/lib/clicksec/queues/${env:CLICKSEC_AGENT_ROLE:-gateway}/baseline',
    directory_permissions: '0700',
    fsync: true,
    recreate: false,
    timeout: '5s',
    // Pinned file_storage rebound compaction can deadlock shutdown/reload.
    compaction: { on_start: false, on_rebound: false },
  };
  config.service.extensions.push(STANDARD_QUEUE_STORAGE);
  for (const id of ['clickhouse', 'clickhouse/rrweb']) {
    const exporter = config.exporters?.[id];
    if (exporter == null) throw new Error(`Standard exporter missing: ${id}`);
    exporter.retry_on_failure.max_elapsed_time = '0s';
    // On ClickHouse 26.5, 10,000 logs over 400 days took 8 seconds to insert, and
    // over 1,000 days 12 seconds. With the usual 5 seconds such an insert would be
    // given up and tried again for ever.
    exporter.timeout = '60s';
    // Do not complete the durable queue item on a volatile async-insert ACK.
    exporter.connection_params = {
      max_partitions_per_insert_block: MAX_DAYS_PER_INSERT,
      wait_for_async_insert: '1',
    };
    exporter.sending_queue = {
      enabled: true,
      sizer: 'bytes',
      queue_size:
        id === 'clickhouse'
          ? `\${env:CLICKSEC_STANDARD_QUEUE_CAPACITY_BYTES:-${STANDARD_QUEUE_CAPACITY_BYTES}}`
          : SMALL_QUEUE_CAPACITY_BYTES,
      num_consumers: 4,
      block_on_overflow: false,
      storage: STANDARD_QUEUE_STORAGE,
      // Item-sized splitting cannot drop an admitted oversized single record.
      // Batching is downstream of persistent admission, including in-flight data.
      batch: {
        sizer: 'items',
        min_size: '${env:HYPERDX_OTEL_BATCH_SEND_BATCH_SIZE:-10000}',
        max_size: '${env:HYPERDX_OTEL_BATCH_SEND_BATCH_MAX_SIZE:-0}',
        flush_timeout: '${env:CLICKSEC_STANDARD_BATCH_FLUSH_TIMEOUT:-5s}',
      },
    };
  }
  applyOldLogPath(config, SMALL_QUEUE_CAPACITY_BYTES);
};
