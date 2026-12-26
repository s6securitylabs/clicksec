import {
  PipelineSchemaVersionError,
  PipelineValidationError,
} from '@/pipelines/errors';
import * as pipelineSchemaModule from '@/pipelines/schema';

const {
  MAX_PIPELINE_DOCUMENT_BYTES,
  parsePipelineDefinition,
  PipelineSchema,
  SourcePlatformConstraints,
} = pipelineSchemaModule;

const destination = { name: 'primary', kind: 'clickhouse-team' } as const;

const getSourceName = (source: unknown, index: number) => {
  if (
    typeof source === 'object' &&
    source !== null &&
    'name' in source &&
    typeof source.name === 'string'
  ) {
    return source.name;
  }
  return `source-${index}`;
};

const sourceCases = [
  {
    name: 'syslog-in',
    kind: 'syslog',
    protocol: 'tcp',
    format: 'rfc5424',
    listenPort: 5514,
  },
  {
    name: 'file-in',
    kind: 'filelog',
    include: ['/var/log/clicksec/*.log'],
  },
  { name: 'journal-in', kind: 'journald', units: ['sshd.service'] },
  {
    name: 'windows-in',
    kind: 'windowseventlog',
    channel: 'Security',
  },
  {
    name: 'kafka-in',
    kind: 'kafka',
    brokers: ['broker.internal:9092'],
    topic: 'security-events',
    sasl: {
      mechanism: 'scram_sha_256',
      username: 'collector',
      password: {
        secretRef: { kind: 'env', name: 'CLICKSEC_TEST_KAFKA_PASSWORD' },
      },
    },
  },
  {
    name: 'webhook-in',
    kind: 'webhook',
    listenPort: 8088,
    path: '/events/security',
  },
  { name: 'kube-in', kind: 'kubernetes', mode: 'cluster' },
  {
    name: 'host-in',
    kind: 'hostmetrics',
    scrapers: ['cpu', 'memory'],
  },
  { name: 'otlp-in', kind: 'otlp' },
] as const;

const definitionFor = (sources: unknown[] = [sourceCases[0]]) => ({
  schemaVersion: 1,
  version: 1,
  name: 'Security ingestion',
  enabled: true,
  target: { role: 'edge' },
  sources,
  processors: [{ preset: 'batch-memory' }],
  routes: sources.map((source, index) => ({
    from: getSourceName(source, index),
    to: destination.name,
  })),
  destinations: [destination],
});

describe('PipelineSchema', () => {
  it.each(sourceCases)('round-trips the $kind source kind', source => {
    const input = definitionFor([source]);
    const parsed = PipelineSchema.parse(input);
    expect(parsed.sources).toEqual(input.sources);
    expect(parsed.processors).toEqual(input.processors);
    expect(parsed.destinations).toEqual([
      expect.objectContaining({
        destinationId: expect.any(String),
        enabled: true,
        kind: 'clickhouse',
        name: 'primary',
      }),
    ]);
    expect(
      PipelineSchema.safeParse({
        ...parsed,
        destinations: parsed.destinations.map(destination => ({
          ...destination,
          destinationId: destination.destinationId,
        })),
      }).success,
    ).toBe(true);
  });

  it('records platform constraints for host-dependent receivers', () => {
    expect(SourcePlatformConstraints.journald).toContain(
      'bundles systemd 255 on Linux amd64',
    );
    expect(SourcePlatformConstraints.journald).toMatch(/journalctl/);
    expect(SourcePlatformConstraints.windowseventlog).toMatch(/Windows/);
  });

  it('allows pipeline reuse of the same preset key and destination kind', () => {
    const first = definitionFor([sourceCases[0]]);
    const second = {
      ...definitionFor([sourceCases[8]]),
      name: 'OTLP ingestion',
    };

    expect(PipelineSchema.parse(first).processors).toEqual(
      PipelineSchema.parse(second).processors,
    );
    expect(PipelineSchema.parse(first).destinations[0].kind).toBe(
      PipelineSchema.parse(second).destinations[0].kind,
    );
  });

  it.each([
    ['pipeline name', (value: string) => ({ ...definitionFor(), name: value })],
    [
      'source name',
      (value: string) => definitionFor([{ ...sourceCases[0], name: value }]),
    ],
    [
      'file include',
      (value: string) =>
        definitionFor([{ ...sourceCases[1], include: [value] }]),
    ],
    [
      'journald unit',
      (value: string) => definitionFor([{ ...sourceCases[2], units: [value] }]),
    ],
    [
      'Windows channel',
      (value: string) => definitionFor([{ ...sourceCases[3], channel: value }]),
    ],
    [
      'Kafka broker',
      (value: string) =>
        definitionFor([{ ...sourceCases[4], brokers: [value] }]),
    ],
    [
      'Kafka topic',
      (value: string) => definitionFor([{ ...sourceCases[4], topic: value }]),
    ],
    [
      'Kafka username',
      (value: string) =>
        definitionFor([
          {
            ...sourceCases[4],
            sasl: { ...sourceCases[4].sasl, username: value },
          },
        ]),
    ],
    [
      'webhook path',
      (value: string) => definitionFor([{ ...sourceCases[5], path: value }]),
    ],
    [
      'destination name',
      (value: string) => ({
        ...definitionFor(),
        routes: [{ from: 'syslog-in', to: value }],
        destinations: [{ ...destination, name: value }],
      }),
    ],
    [
      'route reference',
      (value: string) => ({
        ...definitionFor(),
        routes: [{ from: value, to: destination.name }],
      }),
    ],
  ])('rejects hostile text in %s', (_label, makeDefinition) => {
    for (const hostile of [
      '${env:CLICKSEC_TEST_CANARY}',
      'line\nbreak',
      'nul\0byte',
    ]) {
      expect(PipelineSchema.safeParse(makeDefinition(hostile)).success).toBe(
        false,
      );
    }
  });

  it('accepts only environment secret references for Kafka passwords', () => {
    expect(
      PipelineSchema.safeParse(definitionFor([sourceCases[4]])).success,
    ).toBe(true);

    const inline = definitionFor([
      {
        ...sourceCases[4],
        sasl: { ...sourceCases[4].sasl, password: 'disposable-canary' },
      },
    ]);
    expect(PipelineSchema.safeParse(inline).success).toBe(false);

    const smuggledValue = definitionFor([
      {
        ...sourceCases[4],
        sasl: {
          ...sourceCases[4].sasl,
          password: {
            secretRef: {
              kind: 'env',
              name: 'CLICKSEC_TEST_KAFKA_PASSWORD',
              value: 'disposable-canary',
            },
          },
        },
      },
    ]);
    expect(PipelineSchema.safeParse(smuggledValue).success).toBe(false);
  });

  it('rejects references to missing sources and destinations', () => {
    expect(
      PipelineSchema.safeParse({
        ...definitionFor(),
        routes: [{ from: 'missing-source', to: destination.name }],
      }).success,
    ).toBe(false);
    expect(
      PipelineSchema.safeParse({
        ...definitionFor(),
        routes: [{ from: 'syslog-in', to: 'missing-destination' }],
      }).success,
    ).toBe(false);
  });

  it('rejects duplicate component names', () => {
    expect(
      PipelineSchema.safeParse(
        definitionFor([
          sourceCases[0],
          { ...sourceCases[8], name: 'syslog-in' },
        ]),
      ).success,
    ).toBe(false);
  });

  const destinationIds = [
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000003',
    '00000000-0000-4000-8000-000000000004',
    '00000000-0000-4000-8000-000000000005',
    '00000000-0000-4000-8000-000000000006',
    '00000000-0000-4000-8000-000000000007',
    '00000000-0000-4000-8000-000000000008',
    '00000000-0000-4000-8000-000000000009',
  ] as const;
  const ref = (name: string) => ({
    secretRef: { kind: 'env', name },
  });
  const typedDestinations = [
    {
      destinationId: destinationIds[0],
      name: 'clickhouse',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs', 'metrics', 'traces'],
    },
    {
      destinationId: destinationIds[1],
      name: 'otlp-grpc',
      kind: 'otlp-grpc',
      enabled: true,
      signals: ['logs', 'metrics', 'traces'],
      endpoint: 'https://grpc.collector.example.test:4317',
      authorization: ref('CLICKSEC_OTLP_GRPC_AUTH'),
    },
    {
      destinationId: destinationIds[2],
      name: 'otlp-http',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs', 'metrics', 'traces'],
      endpoint: 'https://http.collector.example.test:4318',
      authorization: ref('CLICKSEC_OTLP_HTTP_AUTH'),
    },
    {
      destinationId: destinationIds[3],
      name: 'kafka',
      kind: 'kafka',
      enabled: true,
      signals: ['logs', 'metrics', 'traces'],
      brokers: ['tls://broker.example.test:9093'],
      topics: {
        logs: 'security-logs',
        metrics: 'security-metrics',
        traces: 'security-traces',
      },
      sasl: {
        mechanism: 'scram_sha_512',
        username: 'collector',
        password: ref('CLICKSEC_KAFKA_PASSWORD'),
      },
    },
    {
      destinationId: destinationIds[4],
      name: 'splunk',
      kind: 'splunk-hec',
      enabled: true,
      signals: ['logs', 'metrics', 'traces'],
      endpoint: 'https://splunk.example.test:8088/services/collector',
      token: ref('CLICKSEC_SPLUNK_HEC_TOKEN'),
    },
    {
      destinationId: destinationIds[5],
      name: 'archive',
      kind: 's3',
      enabled: true,
      signals: ['logs', 'metrics', 'traces'],
      region: 'us-east-1',
      bucket: 'clicksec-telemetry',
      prefix: 'tenant/security',
      endpoint: 'https://s3.example.test',
    },
    {
      destinationId: destinationIds[6],
      name: 'local-file',
      kind: 'file',
      enabled: true,
      signals: ['logs', 'metrics', 'traces'],
      format: 'json',
    },
  ] as const;

  const typedDefinition = (destinations: readonly unknown[]) => ({
    ...definitionFor(),
    routes: destinations.map((candidate, index) => ({
      from: 'syslog-in',
      to:
        typeof candidate === 'object' &&
        candidate != null &&
        'name' in candidate &&
        typeof candidate.name === 'string'
          ? candidate.name
          : `destination-${index}`,
    })),
    destinations,
  });

  it.each(typedDestinations)(
    'accepts the typed $kind destination with exact non-profile signal scope',
    typedDestination => {
      const parsed = PipelineSchema.parse(typedDefinition([typedDestination]));
      expect(parsed.destinations).toEqual([typedDestination]);
      expect(parsed.destinations[0].signals).toEqual([
        'logs',
        'metrics',
        'traces',
      ]);
    },
  );

  it('publishes the admitted component, maturity, queue, and replay truth', () => {
    const schemaModule: Record<string, unknown> = pipelineSchemaModule;
    expect(schemaModule.DESTINATION_CAPABILITIES).toEqual({
      clickhouse: {
        component: 'clickhouse',
        maturity: { logs: 'beta', metrics: 'alpha', traces: 'beta' },
        persistentQueue: true,
        replay: 'logs-idempotent-clickhouse-final',
      },
      'otlp-grpc': {
        component: 'otlp_grpc',
        maturity: { logs: 'stable', metrics: 'stable', traces: 'stable' },
        persistentQueue: true,
        replay: 'not-idempotent',
      },
      'otlp-http': {
        component: 'otlp_http',
        maturity: { logs: 'stable', metrics: 'stable', traces: 'stable' },
        persistentQueue: true,
        replay: 'not-idempotent',
      },
      kafka: {
        component: 'kafka',
        maturity: { logs: 'beta', metrics: 'beta', traces: 'beta' },
        persistentQueue: true,
        replay: 'retained-keyed-consumer-deduplicates',
      },
      'lake-firehose': {
        component: 'kafka',
        maturity: { logs: 'alpha', metrics: 'alpha', traces: 'alpha' },
        persistentQueue: true,
        replay: 'typed-otlp-archive',
      },
      'splunk-hec': {
        component: 'splunk_hec',
        maturity: { logs: 'beta', metrics: 'beta', traces: 'beta' },
        persistentQueue: true,
        replay: 'not-idempotent',
      },
      s3: {
        component: 'awss3',
        maturity: { logs: 'alpha', metrics: 'alpha', traces: 'alpha' },
        persistentQueue: true,
        replay: 'object-writes-not-idempotent',
      },
      file: {
        component: 'file',
        maturity: { logs: 'alpha', metrics: 'alpha', traces: 'alpha' },
        persistentQueue: false,
        replay: 'append-not-idempotent',
      },
    });
  });

  it('requires one to eight destinations with unique immutable ids and names', () => {
    expect(PipelineSchema.safeParse(typedDefinition([])).success).toBe(false);
    expect(
      PipelineSchema.safeParse(
        typedDefinition([
          typedDestinations[0],
          { ...typedDestinations[1], name: 'second' },
        ]),
      ).success,
    ).toBe(true);
    expect(
      PipelineSchema.safeParse(
        typedDefinition([
          typedDestinations[0],
          { ...typedDestinations[1], destinationId: destinationIds[0] },
        ]),
      ).success,
    ).toBe(false);
    expect(
      PipelineSchema.safeParse(
        typedDefinition([
          typedDestinations[0],
          { ...typedDestinations[1], name: typedDestinations[0].name },
        ]),
      ).success,
    ).toBe(false);
    expect(
      PipelineSchema.safeParse({
        ...typedDefinition(
          Array.from({ length: 9 }, (_, index) => ({
            ...typedDestinations[0],
            destinationId: destinationIds.at(index),
            name: `clickhouse-${index}`,
          })),
        ),
        routes: Array.from({ length: 9 }, (_, index) => ({
          from: 'syslog-in',
          to: `clickhouse-${index}`,
        })),
      }).success,
    ).toBe(false);
  });

  it.each([
    'http://collector.example.test:4318',
    'https://collector.unapproved.test:4318',
    'https://user:password@collector.example.test:4318',
    'https://localhost:4318',
    'https://127.0.0.1:4318',
    'https://10.0.0.8:4318',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]:4318',
    'https://collector.example.test:4318?token=inline',
    'https://collector.example.test:4318#fragment',
  ])('rejects unsafe or secret-bearing endpoint %s', endpoint => {
    expect(
      PipelineSchema.safeParse(
        typedDefinition([{ ...typedDestinations[2], endpoint }]),
      ).success,
    ).toBe(false);
  });

  it('rejects arbitrary config, inline secrets, traversal, and selectable OCSF', () => {
    const invalid = [
      {
        ...typedDestinations[1],
        authorization: { value: 'INLINE-SECRET-CANARY' },
      },
      { ...typedDestinations[3], rawYaml: 'exporters: {debug: {}}' },
      {
        ...typedDestinations[3],
        topics: { ...typedDestinations[3].topics, logs: '../escape' },
      },
      { ...typedDestinations[5], bucket: 'Invalid_Bucket' },
      { ...typedDestinations[5], prefix: '../other-tenant' },
      { ...typedDestinations[6], path: '/etc/clicksec/secrets' },
      { ...typedDestinations[6], format: 'ocsf' },
      { ...typedDestinations[0], signals: ['profiles'] },
    ];
    for (const candidate of invalid) {
      expect(
        PipelineSchema.safeParse(typedDefinition([candidate])).success,
      ).toBe(false);
    }
  });

  it('migrates legacy one-destination definitions deterministically without source or processor byte drift', () => {
    const legacy = definitionFor([sourceCases[0]]);
    const first = parsePipelineDefinition(legacy);
    const second = parsePipelineDefinition(structuredClone(legacy));
    expect(first.destinations).toEqual(second.destinations);
    expect(first.destinations[0]).toMatchObject({
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs'],
    });
    expect(JSON.stringify(first.sources)).toBe(JSON.stringify(legacy.sources));
    expect(JSON.stringify(first.processors)).toBe(
      JSON.stringify(legacy.processors),
    );
  });

  it('enforces D-P09 collection and name bounds', () => {
    expect(
      PipelineSchema.safeParse({ ...definitionFor(), name: 'n'.repeat(129) })
        .success,
    ).toBe(false);
    expect(
      PipelineSchema.safeParse(
        definitionFor(
          Array.from({ length: 9 }, (_, index) => ({
            ...sourceCases[8],
            name: `otlp-${index}`,
          })),
        ),
      ).success,
    ).toBe(false);
    expect(
      PipelineSchema.safeParse({
        ...definitionFor(),
        processors: Array.from({ length: 9 }, () => ({
          preset: 'batch-memory',
        })),
      }).success,
    ).toBe(false);
    expect(
      PipelineSchema.safeParse({
        ...definitionFor(),
        routes: Array.from({ length: 9 }, () => ({
          from: 'syslog-in',
          to: destination.name,
        })),
      }).success,
    ).toBe(false);
  });

  it('enforces endpoint, port, source-list, and secret-name bounds', () => {
    expect(
      PipelineSchema.safeParse(
        definitionFor([{ ...sourceCases[0], listenPort: 1023 }]),
      ).success,
    ).toBe(false);
    expect(
      PipelineSchema.safeParse(
        definitionFor([{ ...sourceCases[5], listenPort: 65536 }]),
      ).success,
    ).toBe(false);
    expect(
      PipelineSchema.safeParse(
        definitionFor([{ ...sourceCases[4], brokers: ['broker.internal:0'] }]),
      ).success,
    ).toBe(false);
    expect(
      PipelineSchema.safeParse(
        definitionFor([
          {
            ...sourceCases[1],
            include: Array.from({ length: 17 }, () => '/var/log/*.log'),
          },
        ]),
      ).success,
    ).toBe(false);
    expect(
      PipelineSchema.safeParse(
        definitionFor([
          {
            ...sourceCases[4],
            sasl: {
              ...sourceCases[4].sasl,
              password: {
                secretRef: { kind: 'env', name: 'lowercase-is-rejected' },
              },
            },
          },
        ]),
      ).success,
    ).toBe(false);
  });

  it('rejects a serialized definition larger than 64 KiB', () => {
    const oversized = definitionFor([
      {
        ...sourceCases[1],
        include: Array.from(
          { length: 16 },
          (_, index) => `/var/log/${index}/${'x'.repeat(4090)}`,
        ),
      },
    ]);
    expect(Buffer.byteLength(JSON.stringify(oversized))).toBeGreaterThan(
      MAX_PIPELINE_DOCUMENT_BYTES,
    );
    expect(PipelineSchema.safeParse(oversized).success).toBe(false);
  });

  it.each([undefined, 2])(
    'rejects schemaVersion %s with a typed version error',
    schemaVersion => {
      const input = { ...definitionFor(), schemaVersion };
      expect(() => parsePipelineDefinition(input)).toThrow(
        PipelineSchemaVersionError,
      );
    },
  );

  it('wraps ordinary schema failures in a typed validation error', () => {
    expect(() =>
      parsePipelineDefinition({ ...definitionFor(), name: '' }),
    ).toThrow(PipelineValidationError);
  });
});
