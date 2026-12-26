import { collectorLiteral } from '@/pipelines/collectorLiterals';
import { stampManagedBaseline } from '@/pipelines/managedBaselineIdentity';
import { applyStandardDurability } from '@/pipelines/standardDurability';
export type BaselineFlags = {
  isAllInOneImage: boolean;
  isLocalAppMode: boolean;
  isDev: boolean;
  ingestionApiKey: string;
  isPromqlEnabled: boolean;
  enableDatadogReceiver: boolean;
};

export type CollectorTeam = {
  id?: string;
  apiKey: string;
  collectorAuthenticationEnforced: boolean;
};

export type CollectorWriter = {
  teamId: string;
  endpoint: string;
  database: string;
  username: string;
  password: string;
  /** Selected only by the verified single-node core writer binding. */
  coreLogIdentity?: 'clicksec.core-log-id.v1';
};

type OtelReceiver = {
  protocols: {
    grpc: {
      endpoint: string;
      include_metadata: boolean;
      auth?: { authenticator: string };
    };
    http: {
      endpoint: string;
      cors: { allowed_origins: string[]; allowed_headers: string[] };
      include_metadata: boolean;
      auth?: { authenticator: string };
    };
  };
};

type DatadogReceiver = {
  endpoint: string;
  read_timeout: string;
  auth?: { authenticator: string };
};

export type CollectorServicePipeline = {
  receivers: string[];
  processors?: string[];
  exporters: string[];
};

export type CollectorConfig = {
  extensions: Record<string, any>;
  receivers: Record<string, any> & {
    'otlp/hyperdx'?: OtelReceiver;
    datadog?: DatadogReceiver;
  };
  processors?: Record<string, unknown>;
  connectors?: Record<string, any>;
  exporters?: Record<string, any>;
  service: {
    extensions: string[];
    pipelines: Record<string, CollectorServicePipeline> & {
      traces: CollectorServicePipeline;
      metrics: CollectorServicePipeline;
      'logs/in': CollectorServicePipeline;
      'logs/out-default': CollectorServicePipeline;
      'logs/out-rrweb': CollectorServicePipeline;
    };
  };
};

export type BaselineOptions = {
  team: CollectorTeam | null;
  flags: BaselineFlags;
  writer?: CollectorWriter;
};

export const buildBaseline = ({
  team,
  flags,
  writer,
}: BaselineOptions): CollectorConfig => {
  const apiKeys = team?.apiKey ? [collectorLiteral(team.apiKey)] : [];
  let hasEnvApiKey = false;

  if (flags.isAllInOneImage || flags.isLocalAppMode || flags.isDev) {
    if (flags.ingestionApiKey) {
      apiKeys.push(collectorLiteral(flags.ingestionApiKey));
      hasEnvApiKey = true;
    }
  }

  const collectorAuthenticationEnforced =
    team?.collectorAuthenticationEnforced ?? hasEnvApiKey;

  const collectorConfig: CollectorConfig = {
    extensions: {},
    receivers: {
      nop: null,
      'otlp/hyperdx': {
        protocols: {
          grpc: {
            endpoint: '0.0.0.0:4317',
            include_metadata: true,
          },
          http: {
            endpoint: '0.0.0.0:4318',
            cors: {
              allowed_origins: ['*'],
              allowed_headers: ['*'],
            },
            include_metadata: true,
          },
        },
      },
      prometheus: {
        config: {
          scrape_configs: [
            {
              job_name: 'otelcol',
              scrape_interval: '15s',
              ...(team?.id == null
                ? {}
                : {
                    metric_relabel_configs: [
                      {
                        action: 'replace',
                        replacement: team.id,
                        target_label: 'clicksec_team_id',
                      },
                    ],
                  }),
              static_configs: [
                {
                  targets: [
                    '0.0.0.0:8888',
                    // Only the Collector knows if this is set. Without it, this
                    // repeats the target above, and repeats are scraped once.
                    '${env:CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT:-0.0.0.0:8888}',
                  ],
                },
              ],
            },
          ],
        },
      },
      fluentforward: {
        endpoint: '0.0.0.0:24225',
      },
    },
    connectors: {
      'routing/logs': {
        default_pipelines: ['logs/out-default'],
        error_mode: 'ignore',
        table: [
          {
            context: 'log',
            statement:
              'route() where IsMatch(attributes["rr-web.event"], ".*")',
            pipelines: ['logs/out-rrweb'],
          },
        ],
      },
    },
    exporters: {
      nop: null,
      debug: {
        verbosity: 'detailed',
        sampling_initial: 5,
        sampling_thereafter: 200,
      },
      'clickhouse/rrweb': {
        endpoint:
          (writer == null ? undefined : collectorLiteral(writer.endpoint)) ??
          '${env:CLICKHOUSE_ENDPOINT}',
        database:
          (writer == null ? undefined : collectorLiteral(writer.database)) ??
          '${env:HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE}',
        username:
          (writer == null ? undefined : collectorLiteral(writer.username)) ??
          '${env:CLICKHOUSE_USER}',
        password:
          (writer == null ? undefined : collectorLiteral(writer.password)) ??
          '${env:CLICKHOUSE_PASSWORD}',
        ttl:
          writer == null
            ? '${env:HYPERDX_OTEL_EXPORTER_TABLES_TTL:-720h}'
            : '0s',
        logs_table_name: 'hyperdx_sessions',
        timeout: '5s',
        create_schema:
          writer == null
            ? '${env:HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA:-false}'
            : false,
        json: '${env:HYPERDX_OTEL_EXPORTER_CLICKHOUSE_JSON_ENABLE:-false}',
        retry_on_failure: {
          enabled: true,
          initial_interval: '5s',
          max_interval: '30s',
          max_elapsed_time: '300s',
        },
      },
      clickhouse: {
        endpoint:
          (writer == null ? undefined : collectorLiteral(writer.endpoint)) ??
          '${env:CLICKHOUSE_ENDPOINT}',
        database:
          (writer == null ? undefined : collectorLiteral(writer.database)) ??
          '${env:HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE}',
        username:
          (writer == null ? undefined : collectorLiteral(writer.username)) ??
          '${env:CLICKHOUSE_USER}',
        password:
          (writer == null ? undefined : collectorLiteral(writer.password)) ??
          '${env:CLICKHOUSE_PASSWORD}',
        ttl:
          writer == null
            ? '${env:HYPERDX_OTEL_EXPORTER_TABLES_TTL:-720h}'
            : '0s',
        timeout: '5s',
        create_schema:
          writer == null
            ? '${env:HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA:-false}'
            : false,
        json: '${env:HYPERDX_OTEL_EXPORTER_CLICKHOUSE_JSON_ENABLE:-false}',
        retry_on_failure: {
          enabled: true,
          initial_interval: '5s',
          max_interval: '30s',
          max_elapsed_time: '300s',
        },
      },
    },
    service: {
      extensions: [],
      // Unmanaged processor lists belong to the bootstrap/custom merge.
      // Verified managed writers add their reserved identity contract below.
      pipelines: {
        traces: {
          receivers: ['nop'],
          exporters: ['clickhouse'],
        },
        metrics: {
          receivers: ['prometheus'],
          exporters: ['clickhouse'],
        },
        'logs/in': {
          receivers: ['fluentforward'],
          exporters: ['routing/logs'],
        },
        'logs/out-default': {
          receivers: ['routing/logs'],
          exporters: ['clickhouse'],
        },
        'logs/out-rrweb': {
          receivers: ['routing/logs'],
          exporters: ['clickhouse/rrweb'],
        },
      },
    },
  };

  if (writer != null) stampManagedBaseline(collectorConfig, writer, team);
  else applyStandardDurability(collectorConfig);

  if (apiKeys.length > 0) {
    collectorConfig.service.pipelines.traces.receivers.push('otlp/hyperdx');
    collectorConfig.service.pipelines.metrics.receivers.push('otlp/hyperdx');
    collectorConfig.service.pipelines['logs/in'].receivers.push('otlp/hyperdx');

    if (flags.isPromqlEnabled && collectorConfig.exporters) {
      collectorConfig.exporters.prometheusremotewrite = {
        endpoint: 'http://${env:CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT}/write',
        tls: { insecure: true },
        resource_to_telemetry_conversion: { enabled: true },
      };
      collectorConfig.service.pipelines['metrics/promql'] = {
        receivers: ['otlp/hyperdx'],
        processors: ['memory_limiter', 'batch'],
        exporters: ['prometheusremotewrite'],
      };
    }

    if (collectorAuthenticationEnforced) {
      const otlpReceiver = collectorConfig.receivers['otlp/hyperdx'];
      if (otlpReceiver == null) {
        throw new Error('otlp/hyperdx receiver not found');
      }
      collectorConfig.extensions['bearertokenauth/hyperdx'] = {
        scheme: '',
        tokens: apiKeys,
      };
      otlpReceiver.protocols.grpc.auth = {
        authenticator: 'bearertokenauth/hyperdx',
      };
      otlpReceiver.protocols.http.auth = {
        authenticator: 'bearertokenauth/hyperdx',
      };
      collectorConfig.service.extensions.push('bearertokenauth/hyperdx');
    }
  }

  if (flags.enableDatadogReceiver) {
    collectorConfig.receivers.datadog = {
      endpoint: '0.0.0.0:8126',
      read_timeout: '60s',
    };
    collectorConfig.service.pipelines.traces.receivers.push('datadog');
    collectorConfig.service.pipelines.metrics.receivers.push('datadog');
    collectorConfig.service.pipelines['logs/in'].receivers.push('datadog');

    if (apiKeys.length > 0 && collectorAuthenticationEnforced) {
      collectorConfig.extensions['bearertokenauth/datadog'] = {
        header: 'DD-API-KEY',
        scheme: '',
        tokens: apiKeys,
      };
      collectorConfig.receivers.datadog.auth = {
        authenticator: 'bearertokenauth/datadog',
      };
      collectorConfig.service.extensions.push('bearertokenauth/datadog');
    }
  }

  return collectorConfig;
};
