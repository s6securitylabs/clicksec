import type { CollectorConfig } from '@/pipelines/baseline';

export const OLD_LOGS_EXPORTER = 'clickhouse/set-aside';
/** Stores nothing itself. Views pass the logs on; see
 * docker/otel-collector/schema/seed/00018_otel_logs_set_aside.sql. */
export const OLD_LOGS_TABLE = 'otel_logs_set_aside_in';
/** Second line, for the inserts of the standard exporters only. Older queues can
 * still hold a batch over ClickHouse's own limit of 100 days. */
export const MAX_DAYS_PER_INSERT = '1000';

const NANOSECONDS_PER_DAY = 86_400_000_000_000;
const OLDEST = `UnixNano(Now()) - \${env:CLICKSEC_LOGS_MAX_DAYS_BACK:-90} * ${NANOSECONDS_PER_DAY}`;
const NEWEST = `UnixNano(Now()) + \${env:CLICKSEC_LOGS_MAX_DAYS_AHEAD:-2} * ${NANOSECONDS_PER_DAY}`;
const outside = (time: string) =>
  `(log.${time} < ${OLDEST} or log.${time} > ${NEWEST})`;

/** The log table is split by day, and ClickHouse refuses an insert that covers
 * too many days. The exporter would then try the same batch for ever, and later
 * logs would wait behind it. So logs with a time far from now leave the normal
 * path here, before its queue, for a queue and table of their own. */
export const applyOldLogPath = (
  config: CollectorConfig,
  queueCapacityBytes: number,
): void => {
  const standard = config.exporters?.clickhouse;
  if (config.exporters == null || standard == null) {
    throw new Error('Standard exporter missing: clickhouse');
  }
  const exporter = structuredClone(standard);
  exporter.logs_table_name = OLD_LOGS_TABLE;
  exporter.sending_queue.queue_size = queueCapacityBytes;
  config.exporters[OLD_LOGS_EXPORTER] = exporter;
  config.connectors = {
    ...config.connectors,
    'routing/log-age': {
      default_pipelines: ['logs/out-recent'],
      error_mode: 'ignore',
      table: [
        {
          context: 'log',
          // Without a time of its own, a log is stored under its observed time.
          statement: `route() where (log.time_unix_nano != 0 and ${outside('time_unix_nano')}) or (log.time_unix_nano == 0 and ${outside('observed_time_unix_nano')})`,
          pipelines: ['logs/out-old'],
        },
      ],
    },
  };
  config.processors = {
    ...config.processors,
    // The driver refuses times before 1900. Such a value is never a real time;
    // it is kept as text, and the log is stored under 1970.
    'transform/log-age': {
      error_mode: 'ignore',
      log_statements: [
        {
          context: 'log',
          statements: [
            'set(log.attributes["clicksec.original_time_unix_nano"], String(log.time_unix_nano)) where log.time_unix_nano < 0',
            'set(log.time_unix_nano, 0) where log.time_unix_nano < 0',
            'set(log.observed_time_unix_nano, 0) where log.observed_time_unix_nano < 0',
          ],
        },
      ],
    },
  };
  const { pipelines } = config.service;
  pipelines['logs/out-default'].exporters = ['routing/log-age'];
  pipelines['logs/out-recent'] = {
    receivers: ['routing/log-age'],
    exporters: ['clickhouse'],
  };
  pipelines['logs/out-old'] = {
    receivers: ['routing/log-age'],
    processors: ['transform/log-age'],
    exporters: [OLD_LOGS_EXPORTER],
  };
};
