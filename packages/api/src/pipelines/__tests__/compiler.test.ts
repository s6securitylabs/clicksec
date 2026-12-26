const configState = {
  IS_ALL_IN_ONE_IMAGE: false,
  IS_LOCAL_APP_MODE: false,
  IS_DEV: false,
  INGESTION_API_KEY: '',
  IS_PROMQL_ENABLED: false,
  ENABLE_DATADOG_RECEIVER: false,
};

jest.mock('@/config', () => ({
  PIPELINE_DESTINATION_HOSTNAME_ALLOWLIST: 'example.test',
  get IS_ALL_IN_ONE_IMAGE() {
    return configState.IS_ALL_IN_ONE_IMAGE;
  },
  get IS_LOCAL_APP_MODE() {
    return configState.IS_LOCAL_APP_MODE;
  },
  get IS_DEV() {
    return configState.IS_DEV;
  },
  get INGESTION_API_KEY() {
    return configState.INGESTION_API_KEY;
  },
  get IS_PROMQL_ENABLED() {
    return configState.IS_PROMQL_ENABLED;
  },
  get ENABLE_DATADOG_RECEIVER() {
    return configState.ENABLE_DATADOG_RECEIVER;
  },
}));

import { buildOtelCollectorConfig } from '@/opamp/controllers/opampController';
import {
  compileCollectorConfig,
  type CompileCollectorConfigInput,
} from '@/pipelines/compiler';
import {
  DESTINATION_RUNTIME_IDENTITY_VERSION,
  DESTINATION_RUNTIME_SOURCE,
  destinationRuntimeIdentity,
} from '@/pipelines/destinationRuntimeIdentity';
import {
  parsePipelineDefinition,
  type PipelineDefinition,
  type PipelineSource,
} from '@/pipelines/schema';

const teamCases = [
  { name: 'no-team', team: null },
  {
    name: 'team-open',
    team: {
      apiKey: 'PIPELINE_GOLDEN_TEAM_KEY',
      collectorAuthenticationEnforced: false,
    },
  },
  {
    name: 'team-enforced',
    team: {
      apiKey: 'PIPELINE_GOLDEN_TEAM_KEY',
      collectorAuthenticationEnforced: true,
    },
  },
] as const;

const compilerFlags = {
  isAllInOneImage: false,
  isLocalAppMode: false,
  isDev: false,
  ingestionApiKey: '',
  isPromqlEnabled: false,
  enableDatadogReceiver: false,
  targetRole: 'edge',
} as const;

const syslogDefinition = parsePipelineDefinition(
  {
    schemaVersion: 1,
    version: 7,
    name: 'Forward syslog',
    enabled: true,
    target: { role: 'edge' },
    sources: [
      {
        name: 'syslog-in',
        kind: 'syslog',
        protocol: 'tcp',
        format: 'rfc5424',
        listenPort: 5514,
      },
    ],
    processors: [{ preset: 'batch-memory' }],
    routes: [{ from: 'syslog-in', to: 'gateway' }],
    destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
  },
  'abc123',
);

const compileInput: CompileCollectorConfigInput = {
  team: {
    id: '507f1f77bcf86cd799439011',
    apiKey: 'PIPELINE_COMPILER_TEAM_KEY',
    collectorAuthenticationEnforced: false,
  },
  flags: compilerFlags,
  pipelines: [{ id: 'abc123', definition: syslogDefinition }],
  mode: 'delivery',
};
const runtimeExporterId = (
  destinationKind: PipelineDefinition['destinations'][number]['kind'],
  destinationId: string,
  pipelineId = 'fanout',
) =>
  destinationRuntimeIdentity({
    role: 'edge',
    pipelineId,
    destinationId,
    destinationKind,
  }).runtimeId;

describe('collector compiler pre-refactor golden matrix', () => {
  it('captures every team, auth, env-key, PromQL, and Datadog combination', () => {
    const golden = new Map<string, string>();

    for (const teamCase of teamCases) {
      for (const envKeyEnabled of [false, true]) {
        for (const promqlEnabled of [false, true]) {
          for (const datadogEnabled of [false, true]) {
            configState.IS_DEV = envKeyEnabled;
            configState.INGESTION_API_KEY = envKeyEnabled
              ? 'PIPELINE_GOLDEN_ENV_KEY'
              : '';
            configState.IS_PROMQL_ENABLED = promqlEnabled;
            configState.ENABLE_DATADOG_RECEIVER = datadogEnabled;

            const caseName = [
              teamCase.name,
              `env-${envKeyEnabled ? 'on' : 'off'}`,
              `promql-${promqlEnabled ? 'on' : 'off'}`,
              `datadog-${datadogEnabled ? 'on' : 'off'}`,
            ].join('__');
            golden.set(
              caseName,
              JSON.stringify(buildOtelCollectorConfig(teamCase.team)),
            );
          }
        }
      }
    }

    expect(Object.fromEntries(golden)).toMatchSnapshot();
  });
});

describe('compileCollectorConfig', () => {
  it('pins a delivery-only team writer into baseline and ClickHouse destinations', () => {
    const writer = {
      teamId: '507f1f77bcf86cd799439011',
      endpoint: 'tcp://clickhouse-a:9000?dial_timeout=10s',
      database: 'clicksec_a',
      username: 'writer_a',
      password: 'writer-secret-a',
    };
    const compiled = compileCollectorConfig({
      ...compileInput,
      writer,
      pipelines: [
        {
          id: 'writer-bound',
          definition: parsePipelineDefinition({
            schemaVersion: 1,
            version: 1,
            name: 'Writer bound',
            enabled: true,
            target: { role: 'edge' },
            sources: [{ name: 'in', kind: 'otlp' }],
            processors: [{ preset: 'batch-memory' }],
            routes: [{ from: 'in', to: 'out' }],
            destinations: [{ name: 'out', kind: 'clickhouse-team' }],
          }),
        },
      ],
    });
    const { teamId: _teamId, ...writerConfig } = writer;
    const expected = expect.objectContaining(writerConfig);
    expect(compiled.config.exporters?.clickhouse).toEqual(expected);
    expect(compiled.config.exporters?.['clickhouse/rrweb']).toEqual(expected);
    expect(compiled.config.exporters?.clickhouse).toMatchObject({
      create_schema: false,
    });
    expect(compiled.config.exporters?.['clickhouse/rrweb']).toMatchObject({
      create_schema: false,
    });
    expect(compiled.config.exporters?.prometheusremotewrite).toBeUndefined();
    expect(compiled.config.service.pipelines['metrics/promql']).toBeUndefined();
    expect(
      compiled.config.receivers.prometheus.config.scrape_configs[0]
        .static_configs,
    ).toEqual([{ targets: ['0.0.0.0:8888'] }]);
    const queuePolicy = {
      block_on_overflow: true,
      enabled: true,
      num_consumers: 4,
      queue_size: 1_000,
      sizer: 'items',
    };
    const queueIds = {
      clickhouse:
        'file_storage/clicksec-writer-edge-507f1f77bcf86cd799439011-clickhouse',
      rrweb: 'file_storage/clicksec-writer-edge-507f1f77bcf86cd799439011-rrweb',
    };
    expect(compiled.config.exporters?.clickhouse).toMatchObject({
      sending_queue: { ...queuePolicy, storage: queueIds.clickhouse },
    });
    expect(compiled.config.exporters?.['clickhouse/rrweb']).toMatchObject({
      sending_queue: { ...queuePolicy, storage: queueIds.rrweb },
    });
    expect(compiled.config.extensions[queueIds.clickhouse]).toEqual({
      create_directory: true,
      directory:
        '/var/lib/clicksec/queues/edge/507f1f77bcf86cd799439011/baseline/clickhouse',
      directory_permissions: '0700',
      fsync: true,
      recreate: false,
      timeout: '5s',
    });
    expect(compiled.config.extensions[queueIds.rrweb]).toEqual({
      create_directory: true,
      directory:
        '/var/lib/clicksec/queues/edge/507f1f77bcf86cd799439011/baseline/rrweb',
      directory_permissions: '0700',
      fsync: true,
      recreate: false,
      timeout: '5s',
    });
    expect(compiled.config.service.extensions).toEqual(
      expect.arrayContaining(Object.values(queueIds)),
    );
    const destination = compiled.meta.destinations[0];
    expect(compiled.config.exporters?.[destination.runtimeId]).toEqual(
      expected,
    );
    expect(compiled.config.exporters?.[destination.runtimeId]).toMatchObject({
      create_schema: false,
    });
    expect(compiled.serializedConfig).not.toContain('CLICKHOUSE_USER');
    expect(compiled.serializedConfig).not.toContain(
      'HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE',
    );
    expect(compiled.serializedConfig).not.toContain(
      'CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT',
    );
  });

  it('refuses a writer without an exact delivery team identity', () => {
    const writer = {
      teamId: '507f1f77bcf86cd799439011',
      endpoint: 'tcp://clickhouse-a:9000',
      database: 'clicksec_a',
      username: 'writer_a',
      password: 'writer-secret-a',
    };
    expect(() =>
      compileCollectorConfig({ ...compileInput, mode: 'display', writer }),
    ).toThrow(/delivery team identity/);
    expect(() =>
      compileCollectorConfig({ ...compileInput, team: null, writer }),
    ).toThrow(/delivery team identity/);
    expect(() =>
      compileCollectorConfig({ ...compileInput, mode: 'preview', writer }),
    ).toThrow(/delivery team identity/);
    expect(() =>
      compileCollectorConfig({
        ...compileInput,
        writer: { ...writer, teamId: '507f1f77bcf86cd799439012' },
      }),
    ).toThrow(/delivery team identity/);
    expect(() =>
      compileCollectorConfig({
        ...compileInput,
        team: { ...compileInput.team!, id: '../unsafe-team' },
        writer: { ...writer, teamId: '../unsafe-team' },
      }),
    ).toThrow(/safe team identity/);
  });

  it('gives the ClickHouse scrape target a usable address when none is set', () => {
    const { prometheus } = compileCollectorConfig({
      ...compileInput,
      pipelines: [],
    }).config.receivers;
    const [own, clickhouse] =
      prometheus.config.scrape_configs[0].static_configs[0].targets;

    // An empty target makes the Collector log an error. The same address twice
    // is scraped once.
    expect(own).toBe('0.0.0.0:8888');
    expect(clickhouse).toBe(
      `\${env:CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT:-${own}}`,
    );
  });

  it('stores self-telemetry every 15 seconds with an owning-team label', () => {
    const prometheus = compileCollectorConfig({
      ...compileInput,
      pipelines: [],
    }).config.receivers.prometheus;

    expect(prometheus.config.scrape_configs[0]).toMatchObject({
      scrape_interval: '15s',
      metric_relabel_configs: [
        {
          action: 'replace',
          replacement: '507f1f77bcf86cd799439011',
          target_label: 'clicksec_team_id',
        },
      ],
    });
  });

  it('emits versioned server-owned runtime provenance for each compiled destination', () => {
    const compiled = compileCollectorConfig(compileInput);
    const destination = compiled.meta.destinations[0];
    const identity = destinationRuntimeIdentity({
      role: 'edge',
      pipelineId: 'abc123',
      destinationId: destination.destinationId,
      destinationKind: destination.kind,
    });
    const relabelConfigs =
      compiled.config.receivers.prometheus.config.scrape_configs[0]
        .metric_relabel_configs;

    expect(destination).toMatchObject({
      pipelineId: 'abc123',
      role: 'edge',
      runtimeId: identity.runtimeId,
    });
    expect(relabelConfigs).toEqual(
      expect.arrayContaining([
        {
          action: 'replace',
          replacement: '507f1f77bcf86cd799439011',
          target_label: 'clicksec_team_id',
        },
        ...Object.entries({
          clicksec_runtime_identity_version:
            DESTINATION_RUNTIME_IDENTITY_VERSION,
          clicksec_runtime_source: DESTINATION_RUNTIME_SOURCE,
          clicksec_role: 'edge',
          clicksec_pipeline_id: 'abc123',
          clicksec_destination_id: destination.destinationId,
          clicksec_runtime_id: identity.runtimeId,
        }).map(([target_label, replacement]) => ({
          action: 'replace',
          source_labels: ['exporter'],
          regex: identity.runtimeId,
          replacement,
          target_label,
        })),
      ]),
    );
  });

  it('preserves auth enforcement from a document-shaped team', () => {
    class DocumentShapedTeam {
      get apiKey() {
        return 'PIPELINE_DOCUMENT_TEAM_KEY';
      }

      get collectorAuthenticationEnforced() {
        return true;
      }
    }

    const compiled = compileCollectorConfig({
      ...compileInput,
      team: new DocumentShapedTeam(),
      pipelines: [],
    }).config;

    expect(compiled.extensions['bearertokenauth/hyperdx']).toEqual({
      scheme: '',
      tokens: ['PIPELINE_DOCUMENT_TEAM_KEY'],
    });
    expect(compiled.receivers['otlp/hyperdx']?.protocols.http.auth).toEqual({
      authenticator: 'bearertokenauth/hyperdx',
    });
  });

  it('is byte-deterministic and reports definition metadata', () => {
    const first = compileCollectorConfig(compileInput);
    const second = compileCollectorConfig(compileInput);

    expect(first.serializedConfig).toBe(second.serializedConfig);
    expect(first.meta).toEqual(second.meta);
    expect(first.meta.pipelineVersions).toEqual({ abc123: 7 });
    expect(first.meta.definitionHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('uses a separate namespace without changing owned baseline pipelines', () => {
    const baseline = compileCollectorConfig({
      ...compileInput,
      pipelines: [],
    }).config.service.pipelines;
    const rendered = compileCollectorConfig(compileInput).config;

    expect(rendered.service.pipelines['logs/pipe-abc123']).toEqual({
      receivers: ['syslog/pipe-abc123'],
      processors: [
        'memory_limiter',
        'transform/clicksec-event-id-pipe-abc123',
        'batch',
      ],
      exporters: [
        runtimeExporterId(
          'otlp-http',
          '6831b625-fe0b-530d-bd4a-63f8e5bec462',
          'abc123',
        ),
      ],
    });
    expect(rendered.service.pipelines.traces).toEqual(baseline.traces);
    expect(rendered.service.pipelines.metrics).toEqual(baseline.metrics);
    expect(rendered.service.pipelines['logs/in']).toEqual(baseline['logs/in']);
    expect(rendered.service.pipelines['logs/out-default']).toEqual(
      baseline['logs/out-default'],
    );
    expect(rendered.service.pipelines['logs/out-rrweb']).toEqual(
      baseline['logs/out-rrweb'],
    );
    expect(
      [
        rendered.service.pipelines.traces,
        rendered.service.pipelines.metrics,
        rendered.service.pipelines['logs/in'],
        rendered.service.pipelines['logs/out-default'],
        rendered.service.pipelines['logs/out-rrweb'],
      ].every(pipeline => pipeline.processors == null),
    ).toBe(true);
  });

  it('derives the exact component requirements from a syslog forward render', () => {
    expect(compileCollectorConfig(compileInput).requiredComponents).toEqual({
      receivers: ['fluentforward', 'nop', 'otlp', 'prometheus', 'syslog'],
      processors: ['batch', 'memory_limiter', 'transform'],
      exporters: ['clickhouse', 'debug', 'nop', 'otlp_http'],
      extensions: ['clicksec_guard', 'file_storage'],
      connectors: ['routing'],
    });
  });

  it.each([
    {
      name: 'file log',
      source: {
        name: 'file-in',
        kind: 'filelog',
        include: ['/var/log/clicksec/*.log'],
      },
      component: 'file_log',
      config: {
        include: ['/var/log/clicksec/*.log'],
        start_at: 'end',
        include_file_path: true,
        storage: expect.stringMatching(/^file_storage\/source-[a-f0-9]{64}$/),
      },
    },
    {
      name: 'journald',
      source: {
        name: 'journal-in',
        kind: 'journald',
        units: ['sshd.service'],
      },
      component: 'journald',
      config: { units: ['sshd.service'] },
    },
    {
      name: 'Windows Event Log',
      source: {
        name: 'windows-in',
        kind: 'windowseventlog',
        channel: 'Security',
      },
      component: 'windows_event_log',
      config: { channel: 'Security' },
    },
    {
      name: 'Kafka',
      source: {
        name: 'kafka-in',
        kind: 'kafka',
        brokers: ['broker.internal:9092'],
        topic: 'security-events',
      },
      component: 'kafka',
      config: {
        group_id: expect.stringMatching(/^clicksec-source-[a-f0-9]{64}$/),
        brokers: ['broker.internal:9092'],
        logs: { topics: ['security-events'], encoding: 'otlp_proto' },
        initial_offset: 'latest',
        message_marking: {
          after: true,
          on_error: false,
          on_permanent_error: false,
        },
        error_backoff: {
          enabled: true,
          initial_interval: '1s',
          max_interval: '10s',
          max_elapsed_time: '0s',
        },
      },
    },
    {
      name: 'webhook',
      source: {
        name: 'webhook-in',
        kind: 'webhook',
        listenPort: 8088,
        path: '/events/security',
      },
      component: 'webhook_event',
      config: { endpoint: '0.0.0.0:8088', path: '/events/security' },
    },
    {
      name: 'Kubernetes cluster',
      source: {
        name: 'cluster-in',
        kind: 'kubernetes',
        mode: 'cluster',
      },
      component: 'k8s_cluster',
      config: { auth_type: 'serviceAccount', collection_interval: '10s' },
    },
    {
      name: 'kubelet stats',
      source: {
        name: 'kubelet-in',
        kind: 'kubernetes',
        mode: 'kubelet',
      },
      component: 'kubelet_stats',
      config: {
        auth_type: 'serviceAccount',
        endpoint: 'https://${env:K8S_NODE_NAME}:10250',
        insecure_skip_verify: false,
        ca_file: '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt',
      },
    },
    {
      name: 'host metrics',
      source: {
        name: 'host-in',
        kind: 'hostmetrics',
        scrapers: ['cpu', 'memory'],
      },
      component: 'host_metrics',
      config: {
        collection_interval: '30s',
        scrapers: { cpu: {}, memory: {} },
      },
    },
  ] satisfies Array<{
    name: string;
    source: PipelineSource;
    component: string;
    config: Record<string, unknown>;
  }>)(
    'uses the pinned collector factory and config shape for $name',
    ({ source, component, config }) => {
      const definition = parsePipelineDefinition(
        {
          ...syslogDefinition,
          name: `Validate ${source.kind}`,
          target: { role: 'gateway' },
          sources: [source],
          routes: [{ from: source.name, to: 'clickhouse' }],
          destinations: [{ name: 'clickhouse', kind: 'clickhouse-team' }],
        },
        'factoryprobe',
      );
      const compiled = compileCollectorConfig({
        ...compileInput,
        flags: { ...compilerFlags, targetRole: 'gateway' },
        pipelines: [{ id: 'factoryprobe', definition }],
      });

      expect(compiled.config.receivers).toHaveProperty(
        `${component}/pipe-factoryprobe`,
        config,
      );
      expect(compiled.requiredComponents.receivers).toContain(component);
    },
  );

  it.each([
    ['plain', 'PLAIN'],
    ['scram_sha_256', 'SCRAM-SHA-256'],
    ['scram_sha_512', 'SCRAM-SHA-512'],
  ] as const)(
    'renders Kafka SASL %s using collector spelling %s',
    (mechanism, renderedMechanism) => {
      const kafkaDefinition = parsePipelineDefinition(
        {
          ...syslogDefinition,
          name: `Kafka ${mechanism}`,
          target: { role: 'gateway' },
          sources: [
            {
              name: 'kafka-in',
              kind: 'kafka',
              brokers: ['broker.internal:9092'],
              topic: 'security-events',
              sasl: {
                mechanism,
                username: 'collector',
                password: {
                  secretRef: {
                    kind: 'env',
                    name: 'PIPELINE_KAFKA_PASSWORD',
                  },
                },
              },
            },
          ],
          routes: [{ from: 'kafka-in', to: 'clickhouse' }],
          destinations: [{ name: 'clickhouse', kind: 'clickhouse-team' }],
        },
        'kafkasasl',
      );
      const compiled = compileCollectorConfig({
        ...compileInput,
        flags: { ...compilerFlags, targetRole: 'gateway' },
        pipelines: [{ id: 'kafkasasl', definition: kafkaDefinition }],
      }).config;

      expect(compiled.receivers['kafka/pipe-kafkasasl']).toMatchObject({
        logs: { topics: ['security-events'] },
        auth: {
          sasl: {
            mechanism: renderedMechanism,
            username: 'collector',
            password: '${env:PIPELINE_KAFKA_PASSWORD}',
          },
        },
      });
    },
  );

  it('redacts the team key for display while retaining env secret references', () => {
    const kafkaDefinition: PipelineDefinition = {
      ...syslogDefinition,
      name: 'Kafka logs',
      sources: [
        {
          name: 'kafka-in',
          kind: 'kafka',
          brokers: ['broker.internal:9092'],
          topic: 'security-events',
          sasl: {
            mechanism: 'scram_sha_256',
            username: 'collector',
            password: {
              secretRef: {
                kind: 'env',
                name: 'PIPELINE_KAFKA_PASSWORD',
              },
            },
          },
        },
      ],
      routes: [{ from: 'kafka-in', to: 'gateway' }],
    };
    const delivery = compileCollectorConfig({
      ...compileInput,
      pipelines: [{ id: 'kafka123', definition: kafkaDefinition }],
    }).serializedConfig;
    const display = compileCollectorConfig({
      ...compileInput,
      pipelines: [{ id: 'kafka123', definition: kafkaDefinition }],
      mode: 'display',
    }).serializedConfig;

    expect(delivery).toContain('PIPELINE_COMPILER_TEAM_KEY');
    expect(display).not.toContain('PIPELINE_COMPILER_TEAM_KEY');
    expect(display).toContain('<redacted:team-api-key>');
    expect(delivery).toContain('${env:PIPELINE_KAFKA_PASSWORD}');
    expect(display).toContain('${env:PIPELINE_KAFKA_PASSWORD}');
  });

  it('does not load the Connection model into the compiler dependency graph', () => {
    // This file also imports the controller, whose graph legitimately loads
    // Connection. Observe a fresh compiler graph and prove the guard is active.
    const forbiddenImport = new Error('Compiler loaded the Connection model');
    jest.doMock('@/models/connection', () => {
      throw forbiddenImport;
    });
    try {
      jest.isolateModules(() => {
        expect(() => jest.requireActual('@/pipelines/compiler')).not.toThrow();
        // This module does use Connection, so the guard must stop it.
        expect(() => jest.requireActual('@/pipelines/deliveryMetrics')).toThrow(
          forbiddenImport,
        );
      });
    } finally {
      jest.dontMock('@/models/connection');
    }
  });

  const destinationIds = {
    clickhouse: '10000000-0000-4000-8000-000000000007',
    grpc: '10000000-0000-4000-8000-000000000002',
    http: '10000000-0000-4000-8000-000000000006',
    kafka: '10000000-0000-4000-8000-000000000001',
    splunk: '10000000-0000-4000-8000-000000000005',
    s3: '10000000-0000-4000-8000-000000000003',
    file: '10000000-0000-4000-8000-000000000004',
  } as const;
  const ref = (name: string) => ({
    secretRef: { kind: 'env' as const, name },
  });
  const fanoutDestinations = [
    {
      destinationId: destinationIds.clickhouse,
      name: 'clickhouse',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs'],
    },
    {
      destinationId: destinationIds.grpc,
      name: 'grpc',
      kind: 'otlp-grpc',
      enabled: true,
      signals: ['logs'],
      endpoint: 'https://grpc.collector.example.test:4317',
      authorization: ref('CLICKSEC_OTLP_GRPC_AUTH'),
    },
    {
      destinationId: destinationIds.http,
      name: 'http',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs'],
      endpoint: 'https://http.collector.example.test:4318',
      authorization: ref('CLICKSEC_OTLP_HTTP_AUTH'),
    },
    {
      destinationId: destinationIds.kafka,
      name: 'kafka',
      kind: 'kafka',
      enabled: true,
      signals: ['logs'],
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
      destinationId: destinationIds.splunk,
      name: 'splunk',
      kind: 'splunk-hec',
      enabled: true,
      signals: ['logs'],
      endpoint: 'https://splunk.example.test:8088/services/collector',
      token: ref('CLICKSEC_SPLUNK_TOKEN'),
    },
    {
      destinationId: destinationIds.s3,
      name: 's3',
      kind: 's3',
      enabled: true,
      signals: ['logs'],
      region: 'us-east-1',
      bucket: 'clicksec-security-events',
      prefix: 'tenant/logs',
      endpoint: 'https://s3.example.test',
    },
    {
      destinationId: destinationIds.file,
      name: 'file',
      kind: 'file',
      enabled: true,
      signals: ['logs'],
      format: 'json',
    },
  ] satisfies PipelineDefinition['destinations'];
  const fanoutDefinition = (
    destinations: PipelineDefinition['destinations'] = [...fanoutDestinations],
  ) =>
    parsePipelineDefinition({
      ...syslogDefinition,
      name: 'Seven destination fanout',
      routes: destinations.map(destination => ({
        from: 'syslog-in',
        to: destination.name,
      })),
      destinations,
    });

  it('renders one exact exporter per stable destination id and attaches all in id order', () => {
    const compiled = compileCollectorConfig({
      ...compileInput,
      pipelines: [{ id: 'fanout', definition: fanoutDefinition() }],
    });
    const exporterIds = [
      runtimeExporterId('kafka', destinationIds.kafka),
      runtimeExporterId('otlp-grpc', destinationIds.grpc),
      runtimeExporterId('s3', destinationIds.s3),
      runtimeExporterId('file', destinationIds.file),
      runtimeExporterId('splunk-hec', destinationIds.splunk),
      runtimeExporterId('otlp-http', destinationIds.http),
      runtimeExporterId('clickhouse', destinationIds.clickhouse),
    ];

    expect(compiled.config.service.pipelines['logs/pipe-fanout']).toEqual({
      receivers: ['syslog/pipe-fanout'],
      processors: [
        'memory_limiter',
        'transform/clicksec-event-id-pipe-fanout',
        'batch',
      ],
      exporters: exporterIds,
    });
    expect(
      Object.keys(compiled.config.exporters ?? {}).filter(id =>
        exporterIds.includes(id),
      ),
    ).toHaveLength(7);
    expect(compiled.requiredComponents.exporters).toEqual([
      'awss3',
      'clickhouse',
      'debug',
      'file',
      'kafka',
      'nop',
      'otlp_grpc',
      'otlp_http',
      'splunk_hec',
    ]);
  });

  it('stamps one tenant-bound identity before all seven fanout destinations', () => {
    const forward = compileCollectorConfig({
      ...compileInput,
      pipelines: [{ id: 'fanout', definition: fanoutDefinition() }],
    });
    const reverse = compileCollectorConfig({
      ...compileInput,
      pipelines: [
        {
          id: 'fanout',
          definition: fanoutDefinition([...fanoutDestinations].reverse()),
        },
      ],
    });
    const processorId = 'transform/clicksec-event-id-pipe-fanout';
    const processor = Object.entries(forward.config.processors ?? {}).find(
      ([name]) => name === processorId,
    )?.[1];
    if (processor == null || typeof processor !== 'object') {
      throw new Error('Expected the event identity processor');
    }
    const logStatements = Reflect.get(processor, 'log_statements');
    const firstStatementGroup = Array.isArray(logStatements)
      ? logStatements.at(0)
      : undefined;
    if (
      firstStatementGroup == null ||
      typeof firstStatementGroup !== 'object'
    ) {
      throw new Error('Expected an event identity statement group');
    }
    const statements = Reflect.get(firstStatementGroup, 'statements');
    if (
      !Array.isArray(statements) ||
      !statements.every(statement => typeof statement === 'string')
    ) {
      throw new Error('Expected string event identity statements');
    }

    expect(processor).toMatchObject({ error_mode: 'propagate' });
    // Source and pipeline provenance are authoritative and stamped alongside
    // the raw identity before fanout. Remove caller outer/source markers.
    expect(statements).toHaveLength(13);
    expect(
      statements
        .slice(0, 3)
        .every(statement => statement.includes('delete_matching_keys(')),
    ).toBe(true);
    expect(
      statements.slice(3, 7).every(statement => statement.includes(' where ')),
    ).toBe(true);
    const stamping = statements.slice(7);
    expect(stamping[0]).toContain('507f1f77bcf86cd799439011');
    expect(stamping[0]).toContain('fanout');
    expect(stamping[0]).toContain('clicksec.transport-id.v0');
    expect(stamping[0]).toContain('SHA256(Concat(');
    expect(stamping[0]).not.toContain(' where ');
    expect(stamping[1]).toContain('clicksec.event_id_version');
    expect(stamping[1]).toContain('clicksec.transport-id.v0');
    expect(stamping[2]).toContain('clicksec.team_id');
    expect(stamping[3]).toContain('clicksec.pipeline_id');
    expect(stamping[4]).toContain('clicksec.source_name');
    expect(stamping[5]).toBe(
      'delete_matching_keys(log.attributes, "^clicksec[.]replay_command_id$")',
    );
    expect(
      forward.config.service.pipelines['logs/pipe-fanout'].processors,
    ).toEqual(['memory_limiter', processorId, 'batch']);
    expect(
      Object.entries(reverse.config.processors ?? {}).find(
        ([name]) => name === processorId,
      )?.[1],
    ).toEqual(processor);
    expect(reverse.serializedConfig).toBe(forward.serializedConfig);
  });

  it('rejects identity stamping when tenant identity is unavailable', () => {
    expect(() =>
      compileCollectorConfig({
        ...compileInput,
        team: null,
        pipelines: [{ id: 'fanout', definition: fanoutDefinition() }],
      }),
    ).toThrow('Tenant identity is required for compiled event identity');
  });

  it('renders one bounded persistent queue and file storage extension per remote destination', () => {
    const compiled = compileCollectorConfig({
      ...compileInput,
      pipelines: [{ id: 'fanout', definition: fanoutDefinition() }],
    });
    const remoteIds = Object.values(destinationIds).filter(
      destinationId => destinationId !== destinationIds.file,
    );
    const extensionIds = remoteIds.map(
      destinationId => `file_storage/queue-edge-fanout-${destinationId}`,
    );

    expect(compiled.config.service.extensions).toEqual([
      ...[...extensionIds, 'file_storage/standard'].sort(),
      'clicksec_guard/managed',
    ]);
    expect(compiled.requiredComponents.extensions).toEqual([
      'clicksec_guard',
      'file_storage',
    ]);
    for (const destinationId of remoteIds) {
      const extensionId = `file_storage/queue-edge-fanout-${destinationId}`;
      expect(Reflect.get(compiled.config.extensions, extensionId)).toEqual({
        create_directory: true,
        directory: `/var/lib/clicksec/queues/edge/fanout/${destinationId}`,
        directory_permissions: '0700',
        fsync: true,
        recreate: false,
        timeout: '5s',
      });
      const exporter = Object.entries(compiled.config.exporters ?? {}).find(
        ([id]) => id.endsWith(`-${destinationId}`),
      )?.[1];
      expect(exporter).toEqual(
        expect.objectContaining({
          retry_on_failure: {
            enabled: true,
            initial_interval: '1s',
            max_elapsed_time: '10m',
            max_interval: '5s',
            multiplier: 1.5,
          },
          timeout: '5s',
          sending_queue: {
            block_on_overflow: true,
            enabled: true,
            num_consumers: 4,
            queue_size: 1000,
            sizer: 'items',
            storage: extensionId,
            // Collector 0.167.0 batches ClickHouse rows by default, 0.155.0
            // does not. Off keeps one ClickHouse result per request on both.
            ...(destinationId === destinationIds.clickhouse
              ? { batch: { enabled: false } }
              : {}),
          },
        }),
      );
    }
    expect(
      compiled.config.exporters?.[
        runtimeExporterId('file', destinationIds.file)
      ],
    ).not.toHaveProperty('sending_queue');
  });

  it('keeps queue storage identity stable across destination rename and reorder', () => {
    const renamed = [...fanoutDestinations]
      .reverse()
      .map(destination =>
        destination.destinationId === destinationIds.http
          ? { ...destination, name: 'renamed-http' }
          : destination,
      );
    const original = compileCollectorConfig({
      ...compileInput,
      pipelines: [{ id: 'fanout', definition: fanoutDefinition() }],
    }).config;
    const changed = compileCollectorConfig({
      ...compileInput,
      pipelines: [{ id: 'fanout', definition: fanoutDefinition(renamed) }],
    }).config;

    expect(Object.keys(changed.extensions).sort()).toEqual(
      Object.keys(original.extensions).sort(),
    );
    expect(changed.service.extensions).toEqual(original.service.extensions);
  });

  it('emits only typed TLS-safe configs, managed secret references, and a server-derived file path', () => {
    const exporters = compileCollectorConfig({
      ...compileInput,
      pipelines: [{ id: 'fanout', definition: fanoutDefinition() }],
    }).config.exporters;

    expect(exporters).toEqual(
      expect.objectContaining({
        [runtimeExporterId('otlp-grpc', destinationIds.grpc)]:
          expect.objectContaining({
            endpoint: 'grpc.collector.example.test:4317',
            headers: { authorization: '${env:CLICKSEC_OTLP_GRPC_AUTH}' },
            tls: { insecure: false },
          }),
        [runtimeExporterId('otlp-http', destinationIds.http)]:
          expect.objectContaining({
            endpoint: 'https://http.collector.example.test:4318',
            headers: { authorization: '${env:CLICKSEC_OTLP_HTTP_AUTH}' },
          }),
        [runtimeExporterId('kafka', destinationIds.kafka)]:
          expect.objectContaining({
            brokers: ['broker.example.test:9093'],
            tls: { insecure: false },
            auth: {
              sasl: {
                mechanism: 'SCRAM-SHA-512',
                username: 'collector',
                password: '${env:CLICKSEC_KAFKA_PASSWORD}',
              },
            },
            logs: { encoding: 'otlp_proto', topic: 'security-logs' },
          }),
        [runtimeExporterId('splunk-hec', destinationIds.splunk)]:
          expect.objectContaining({
            endpoint: 'https://splunk.example.test:8088/services/collector',
            token: '${env:CLICKSEC_SPLUNK_TOKEN}',
          }),
        [runtimeExporterId('s3', destinationIds.s3)]: expect.objectContaining({
          marshaler: 'otlp_json',
          s3uploader: {
            disable_ssl: false,
            endpoint: 'https://s3.example.test',
            s3_force_path_style: true,
            region: 'us-east-1',
            s3_bucket: 'clicksec-security-events',
            s3_prefix: 'tenant/logs',
          },
        }),
        [runtimeExporterId('file', destinationIds.file)]: {
          append: true,
          create_directory: true,
          directory_permissions: '0750',
          format: 'json',
          path: `/var/lib/clicksec/destinations/${destinationIds.file}/telemetry.json`,
        },
      }),
    );
    const s3Exporter = Object.entries(exporters ?? {}).find(
      ([id]) => id === runtimeExporterId('s3', destinationIds.s3),
    )?.[1];
    expect(s3Exporter).not.toHaveProperty('resource_attrs_to_s3');
    expect(JSON.stringify(exporters)).not.toContain('INLINE-SECRET-CANARY');
    expect(JSON.stringify(exporters)).not.toContain('ocsf');
  });

  it('sorts destination rows before config and definition hashing', () => {
    const forward = compileCollectorConfig({
      ...compileInput,
      pipelines: [{ id: 'fanout', definition: fanoutDefinition() }],
    });
    const reverse = compileCollectorConfig({
      ...compileInput,
      pipelines: [
        {
          id: 'fanout',
          definition: fanoutDefinition([...fanoutDestinations].reverse()),
        },
      ],
    });
    expect(reverse.serializedConfig).toBe(forward.serializedConfig);
    expect(reverse.meta.definitionHash).toBe(forward.meta.definitionHash);
    expect(reverse.meta.pipelineVersions).toEqual(
      forward.meta.pipelineVersions,
    );
  });

  it('reports deterministic component and honest capability metadata without a lake claim', () => {
    const compiled = compileCollectorConfig({
      ...compileInput,
      pipelines: [{ id: 'fanout', definition: fanoutDefinition() }],
    });
    const meta = compiled.meta as typeof compiled.meta & {
      destinations: unknown[];
    };
    expect(meta.destinations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          component: 'kafka',
          destinationId: destinationIds.kafka,
          kind: 'kafka',
          maturity: { logs: 'beta', metrics: 'beta', traces: 'beta' },
          replay: 'retained-keyed-consumer-deduplicates',
        }),
        expect.objectContaining({
          component: 'file',
          destinationId: destinationIds.file,
          maturity: { logs: 'alpha', metrics: 'alpha', traces: 'alpha' },
          persistentQueue: false,
        }),
      ]),
    );
    expect(JSON.stringify(meta.destinations)).not.toMatch(/iceberg|lake/i);
  });

  it('keeps the legacy receiver byte-exact and limits the processor delta to identity', () => {
    const compiled = compileCollectorConfig(compileInput).config;
    expect(JSON.stringify(compiled.receivers['syslog/pipe-abc123'])).toBe(
      JSON.stringify({
        tcp: { listen_address: '0.0.0.0:5514' },
        protocol: 'rfc5424',
      }),
    );
    expect(Object.keys(compiled.processors ?? {})).toEqual([
      'transform/log-age',
      'transform/clicksec-event-id-pipe-abc123',
    ]);
    expect(
      JSON.stringify(compiled.service.pipelines['logs/pipe-abc123'].processors),
    ).toBe(
      JSON.stringify([
        'memory_limiter',
        'transform/clicksec-event-id-pipe-abc123',
        'batch',
      ]),
    );
  });
});
