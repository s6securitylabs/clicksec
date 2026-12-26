import type { PipelineDestination } from '@/pipelines/destinations';

export type RemoteDestinationKind = Exclude<
  PipelineDestination['kind'],
  'file'
>;

const boundedPolicy = () =>
  Object.freeze({
    retry: Object.freeze({
      enabled: true as const,
      initialInterval: '1s',
      maxInterval: '5s',
      maxElapsedTime: '10m',
      multiplier: 1.5,
    }),
    timeout: '5s',
    sendingQueue: Object.freeze({
      enabled: true as const,
      sizer: 'items' as const,
      queueSize: 1_000,
      numConsumers: 4,
      blockOnOverflow: true as const,
    }),
  });
const boundedCeiling = () =>
  Object.freeze({
    queueSize: 10_000,
    numConsumers: 16,
    retryInitialIntervalSeconds: 5,
    retryMaxIntervalSeconds: 30,
    retryMaxElapsedSeconds: 3_600,
    retryMultiplier: 3,
    timeoutSeconds: 30,
  });

export const REMOTE_QUEUE_POLICY_BY_KIND = Object.freeze({
  clickhouse: boundedPolicy(),
  'otlp-grpc': boundedPolicy(),
  'otlp-http': boundedPolicy(),
  kafka: boundedPolicy(),
  'lake-firehose': boundedPolicy(),
  'splunk-hec': boundedPolicy(),
  s3: boundedPolicy(),
} satisfies Record<RemoteDestinationKind, ReturnType<typeof boundedPolicy>>);
export const REMOTE_QUEUE_POLICY_CEILINGS_BY_KIND = Object.freeze({
  clickhouse: boundedCeiling(),
  'otlp-grpc': boundedCeiling(),
  'otlp-http': boundedCeiling(),
  kafka: boundedCeiling(),
  'lake-firehose': boundedCeiling(),
  'splunk-hec': boundedCeiling(),
  s3: boundedCeiling(),
} satisfies Record<RemoteDestinationKind, ReturnType<typeof boundedCeiling>>);
export const remoteQueuePolicyFor = (kind: RemoteDestinationKind) => {
  switch (kind) {
    case 'clickhouse':
      return REMOTE_QUEUE_POLICY_BY_KIND.clickhouse;
    case 'otlp-grpc':
      return REMOTE_QUEUE_POLICY_BY_KIND['otlp-grpc'];
    case 'otlp-http':
      return REMOTE_QUEUE_POLICY_BY_KIND['otlp-http'];
    case 'lake-firehose':
      return REMOTE_QUEUE_POLICY_BY_KIND['lake-firehose'];
    case 'kafka':
      return REMOTE_QUEUE_POLICY_BY_KIND.kafka;
    case 'splunk-hec':
      return REMOTE_QUEUE_POLICY_BY_KIND['splunk-hec'];
    case 's3':
      return REMOTE_QUEUE_POLICY_BY_KIND.s3;
  }
};
