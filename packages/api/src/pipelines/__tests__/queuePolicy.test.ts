import type { PipelineDestination } from '@/pipelines/schema';

type QueueRole = 'edge' | 'gateway';
type QueueStorageIdentity = Readonly<{
  extensionId: string;
  directory: string;
}>;
type QueuePolicyModule = Readonly<{
  REMOTE_QUEUE_POLICY_BY_KIND: Readonly<
    Record<
      Exclude<PipelineDestination['kind'], 'file'>,
      Readonly<{
        retry: Readonly<{
          enabled: true;
          initialInterval: string;
          maxInterval: string;
          maxElapsedTime: string;
          multiplier: number;
        }>;
        timeout: string;
        sendingQueue: Readonly<{
          enabled: true;
          sizer: 'items';
          queueSize: number;
          numConsumers: number;
          blockOnOverflow: true;
        }>;
      }>
    >
  >;
  REMOTE_QUEUE_POLICY_CEILINGS_BY_KIND: Readonly<
    Record<
      Exclude<PipelineDestination['kind'], 'file'>,
      Readonly<{
        queueSize: number;
        numConsumers: number;
        retryInitialIntervalSeconds: number;
        retryMaxIntervalSeconds: number;
        retryMaxElapsedSeconds: number;
        retryMultiplier: number;
        timeoutSeconds: number;
      }>
    >
  >;
  remoteQueuePolicyFor: (
    kind: Exclude<PipelineDestination['kind'], 'file'>,
  ) => Readonly<{
    retry: Readonly<{
      enabled: true;
      initialInterval: string;
      maxInterval: string;
      maxElapsedTime: string;
      multiplier: number;
    }>;
    timeout: string;
    sendingQueue: Readonly<{
      enabled: true;
      sizer: 'items';
      queueSize: number;
      numConsumers: number;
      blockOnOverflow: true;
    }>;
  }>;
  isRemoteQueueDestination: (destination: {
    kind: PipelineDestination['kind'];
    enabled: boolean;
  }) => boolean;
  queueStorageIdentity: (input: {
    role: QueueRole;
    pipelineId: string;
    destinationId: string;
  }) => QueueStorageIdentity;
  assertUniqueQueueStorageIdentities: (
    identities: readonly QueueStorageIdentity[],
  ) => void;
}>;

const policy = () =>
  jest.requireActual<QueuePolicyModule>('@/pipelines/queuePolicy');
type RemoteKind = Exclude<PipelineDestination['kind'], 'file'>;
const ceilingFor = (kind: RemoteKind) => {
  const ceilings = policy().REMOTE_QUEUE_POLICY_CEILINGS_BY_KIND;
  switch (kind) {
    case 'clickhouse':
      return ceilings.clickhouse;
    case 'otlp-grpc':
      return ceilings['otlp-grpc'];
    case 'otlp-http':
      return ceilings['otlp-http'];
    case 'kafka':
      return ceilings.kafka;
    case 'lake-firehose':
      return ceilings['lake-firehose'];
    case 'splunk-hec':
      return ceilings['splunk-hec'];
    case 's3':
      return ceilings.s3;
  }
};

const remoteId = '30000000-0000-4000-8000-000000000001';
const fileId = '30000000-0000-4000-8000-000000000002';
const remote = (
  overrides: Partial<Extract<PipelineDestination, { kind: 'otlp-http' }>> = {},
): Extract<PipelineDestination, { kind: 'otlp-http' }> => ({
  destinationId: remoteId,
  name: 'primary-otlp',
  kind: 'otlp-http',
  enabled: true,
  signals: ['logs'],
  endpoint: 'https://collector.example.test:4318',
  ...overrides,
});
const localFile = (): Extract<PipelineDestination, { kind: 'file' }> => ({
  destinationId: fileId,
  name: 'local-file',
  kind: 'file',
  enabled: true,
  signals: ['logs'],
  format: 'json',
});

describe('persistent destination queue policy', () => {
  const remoteKinds = [
    'clickhouse',
    'otlp-grpc',
    'otlp-http',
    'kafka',
    'lake-firehose',
    'splunk-hec',
    's3',
  ] as const;

  it.each(remoteKinds)(
    'uses an explicit bounded retry, timeout, capacity, consumer, and overflow policy for %s',
    kind => {
      expect(policy().remoteQueuePolicyFor(kind)).toEqual({
        retry: {
          enabled: true,
          initialInterval: '1s',
          maxInterval: '5s',
          maxElapsedTime: '10m',
          multiplier: 1.5,
        },
        timeout: '5s',
        sendingQueue: {
          enabled: true,
          sizer: 'items',
          queueSize: 1_000,
          numConsumers: 4,
          blockOnOverflow: true,
        },
      });
      expect(ceilingFor(kind)).toEqual({
        queueSize: 10_000,
        numConsumers: 16,
        retryInitialIntervalSeconds: 5,
        retryMaxIntervalSeconds: 30,
        retryMaxElapsedSeconds: 3_600,
        retryMultiplier: 3,
        timeoutSeconds: 30,
      });
    },
  );

  it('publishes one immutable policy and ceiling for every remote kind', () => {
    expect(Object.keys(policy().REMOTE_QUEUE_POLICY_BY_KIND).sort()).toEqual([
      'clickhouse',
      'kafka',
      'lake-firehose',
      'otlp-grpc',
      'otlp-http',
      's3',
      'splunk-hec',
    ]);
    expect(
      Object.keys(policy().REMOTE_QUEUE_POLICY_CEILINGS_BY_KIND).sort(),
    ).toEqual([
      'clickhouse',
      'kafka',
      'lake-firehose',
      'otlp-grpc',
      'otlp-http',
      's3',
      'splunk-hec',
    ]);
    expect(Object.isFrozen(policy().REMOTE_QUEUE_POLICY_BY_KIND)).toBe(true);
    expect(Object.isFrozen(policy().REMOTE_QUEUE_POLICY_CEILINGS_BY_KIND)).toBe(
      true,
    );
  });

  it('does not expose the former unscoped policy that could drift across kinds', () => {
    expect(policy()).not.toHaveProperty('REMOTE_QUEUE_POLICY');
  });

  it.each(remoteKinds)(
    'keeps the %s policy below every declared ceiling',
    kind => {
      const configured = policy().remoteQueuePolicyFor(kind);
      const ceiling = ceilingFor(kind);
      expect(configured).toEqual({
        retry: {
          enabled: true,
          initialInterval: '1s',
          maxInterval: '5s',
          maxElapsedTime: '10m',
          multiplier: 1.5,
        },
        timeout: '5s',
        sendingQueue: {
          enabled: true,
          sizer: 'items',
          queueSize: 1_000,
          numConsumers: 4,
          blockOnOverflow: true,
        },
      });
      expect(configured.sendingQueue.queueSize).toBeLessThanOrEqual(
        ceiling.queueSize,
      );
      expect(configured.sendingQueue.numConsumers).toBeLessThanOrEqual(
        ceiling.numConsumers,
      );
      expect(configured.retry.multiplier).toBeLessThanOrEqual(
        ceiling.retryMultiplier,
      );
    },
  );

  it.each(remoteKinds)(
    'enables persistent queues for remote %s destinations',
    kind => {
      expect(policy().isRemoteQueueDestination({ ...remote(), kind })).toBe(
        true,
      );
    },
  );

  it('does not create a persistent queue for the local file destination', () => {
    expect(policy().isRemoteQueueDestination(localFile())).toBe(false);
  });

  it('does not create a persistent queue for a disabled remote destination', () => {
    expect(policy().isRemoteQueueDestination(remote({ enabled: false }))).toBe(
      false,
    );
  });

  it('derives a confined stable identity only from role, pipeline id, and destination id', () => {
    expect(
      policy().queueStorageIdentity({
        role: 'gateway',
        pipelineId: 'pipeline-42',
        destinationId: remoteId,
      }),
    ).toEqual({
      extensionId: `file_storage/queue-gateway-pipeline-42-${remoteId}`,
      directory: `/var/lib/clicksec/queues/gateway/pipeline-42/${remoteId}`,
    });
  });

  it('keeps identity stable through destination rename and UI reorder', () => {
    const first = policy().queueStorageIdentity({
      role: 'edge',
      pipelineId: 'pipeline-42',
      destinationId: remote().destinationId,
    });
    const renamedAndReordered = [
      localFile(),
      remote({ name: 'renamed-without-storage-churn' }),
    ];
    const second = policy().queueStorageIdentity({
      role: 'edge',
      pipelineId: 'pipeline-42',
      destinationId: renamedAndReordered[1].destinationId,
    });
    expect(second).toEqual(first);
  });

  it('never includes names, team ids, endpoints, or secret references in storage identity', () => {
    const serialized = JSON.stringify(
      policy().queueStorageIdentity({
        role: 'edge',
        pipelineId: 'pipeline-42',
        destinationId: remoteId,
      }),
    );
    expect(serialized).not.toContain('primary-otlp');
    expect(serialized).not.toContain('team-secret-canary');
    expect(serialized).not.toContain('collector.example.test');
    expect(serialized).not.toContain('DESTINATION_AUTH_SECRET');
  });

  it('rejects duplicate storage identities', () => {
    const identity = policy().queueStorageIdentity({
      role: 'edge',
      pipelineId: 'pipeline-42',
      destinationId: remoteId,
    });
    expect(() =>
      policy().assertUniqueQueueStorageIdentities([identity, identity]),
    ).toThrow('Queue storage identity collision');
  });

  it.each(['../escape', 'Uppercase', 'pipeline_with_underscore', ''])(
    'rejects an unsafe pipeline id before deriving queue paths: %j',
    pipelineId => {
      expect(() =>
        policy().queueStorageIdentity({
          role: 'edge',
          pipelineId,
          destinationId: remoteId,
        }),
      ).toThrow('Pipeline id is not queue-path safe');
    },
  );
});
