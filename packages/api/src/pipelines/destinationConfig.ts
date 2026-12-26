import type { CollectorTeam } from '@/pipelines/baseline';
import { collectorLiteral } from '@/pipelines/collectorLiterals';
import type { CollectorRuntimeConfig } from '@/pipelines/compilerConfig';
import { configureDestinationQueue } from '@/pipelines/destinationQueueConfig';
import { destinationRuntimeIdentity } from '@/pipelines/destinationRuntimeIdentity';
import { addDestinationTelemetry } from '@/pipelines/destinationTelemetry';
import { destinationTransports } from '@/pipelines/destinationTransports';
import { renderLakeDestination } from '@/pipelines/lakeDestinationConfig';
import type { QueueRole } from '@/pipelines/queuePolicy';
import {
  DESTINATION_CAPABILITIES,
  PIPELINE_DESTINATION_FILE_ROOT,
  type PipelineDestination,
  type PipelineSignal,
} from '@/pipelines/schema';

export type DestinationCompilerMode = 'delivery' | 'display';
export type DestinationDeliveryPolicy =
  | 'persistent-exporter-queue'
  | 'lifecycle-terminal-result';
export type CompiledDestinationMetadata = {
  pipelineId: string;
  role: QueueRole;
  destinationId: string;
  runtimeId: string;
  deliveryComponentId?: string;
  transports?: Array<{
    runtimeId: string;
    deliveryComponentId?: string;
    signals: PipelineSignal[];
  }>;
  name: string;
  kind: PipelineDestination['kind'];
  enabled: boolean;
  signals: PipelineSignal[];
  component: string;
  maturity: Record<PipelineSignal, 'alpha' | 'beta' | 'stable'>;
  persistentQueue: boolean;
  replay: string;
};

const DISPLAY_TEAM_KEY = '<redacted:team-api-key>';
const secretReference = (value: { secretRef: { kind: 'env'; name: string } }) =>
  `\${env:${value.secretRef.name}}`;

const kafkaSaslMechanism = (
  mechanism: 'plain' | 'scram_sha_256' | 'scram_sha_512',
) => {
  switch (mechanism) {
    case 'plain':
      return 'PLAIN';
    case 'scram_sha_256':
      return 'SCRAM-SHA-256';
    case 'scram_sha_512':
      return 'SCRAM-SHA-512';
  }
};

const endpointAuthorization = (
  destination: Extract<
    PipelineDestination,
    { kind: 'otlp-grpc' | 'otlp-http' }
  >,
  team: CollectorTeam | null,
  mode: DestinationCompilerMode,
) => {
  if (destination.authorization != null) {
    return secretReference(destination.authorization);
  }
  if (
    destination.kind !== 'otlp-http' ||
    destination.endpoint !== 'managed-gateway'
  ) {
    return undefined;
  }
  if (team?.apiKey == null) return '${env:EDGE_INGESTION_API_KEY:-}';
  return mode === 'delivery' ? collectorLiteral(team.apiKey) : DISPLAY_TEAM_KEY;
};

const renderDestination = (
  destination: PipelineDestination,
  exporterId: string,
  config: CollectorRuntimeConfig,
  team: CollectorTeam | null,
  mode: DestinationCompilerMode,
  pipelineId: string,
): {
  exporterId: string;
  consumerId?: string;
  config: Record<string, unknown>;
} => {
  switch (destination.kind) {
    case 'clickhouse': {
      const clickhouse = config.exporters?.clickhouse;
      if (clickhouse == null) throw new Error('ClickHouse exporter not found');
      return { exporterId, config: structuredClone(clickhouse) };
    }
    case 'otlp-grpc': {
      const authorization = endpointAuthorization(destination, team, mode);
      return {
        exporterId,
        config: {
          endpoint: collectorLiteral(new URL(destination.endpoint).host),
          ...(authorization == null ? {} : { headers: { authorization } }),
          tls: { insecure: false },
        },
      };
    }
    case 'otlp-http': {
      const authorization = endpointAuthorization(destination, team, mode);
      return {
        exporterId,
        config: {
          endpoint:
            destination.endpoint === 'managed-gateway'
              ? 'http://otel-collector:4318'
              : collectorLiteral(destination.endpoint),
          ...(authorization == null ? {} : { headers: { authorization } }),
        },
      };
    }
    case 'lake-firehose':
      return renderLakeDestination(
        destination,
        exporterId,
        pipelineId,
        config,
        team,
      );
    case 'kafka':
      return {
        exporterId,
        config: {
          brokers: destination.brokers.map(broker =>
            collectorLiteral(new URL(broker).host),
          ),
          tls: { insecure: false },
          ...(destination.sasl == null
            ? {}
            : {
                auth: {
                  sasl: {
                    mechanism: kafkaSaslMechanism(destination.sasl.mechanism),
                    username: collectorLiteral(destination.sasl.username),
                    password: secretReference(destination.sasl.password),
                  },
                },
              }),
          logs: {
            encoding: 'otlp_proto',
            topic: collectorLiteral(destination.topics.logs),
          },
          metrics: {
            encoding: 'otlp_proto',
            topic: collectorLiteral(destination.topics.metrics),
          },
          traces: {
            encoding: 'otlp_proto',
            topic: collectorLiteral(destination.topics.traces),
          },
        },
      };
    case 'splunk-hec':
      return {
        exporterId,
        config: {
          endpoint: collectorLiteral(destination.endpoint),
          log_data_enabled: true,
          token: secretReference(destination.token),
        },
      };
    case 's3':
      return {
        exporterId,
        config: {
          marshaler: 'otlp_json',
          s3uploader: {
            region: destination.region,
            s3_bucket: destination.bucket,
            s3_prefix: destination.prefix,
            ...(destination.endpoint == null
              ? {}
              : {
                  endpoint: collectorLiteral(destination.endpoint),
                  s3_force_path_style: true,
                }),
            disable_ssl: false,
          },
        },
      };
    case 'file':
      return {
        exporterId,
        config: {
          append: true,
          create_directory: true,
          directory_permissions: '0750',
          format: destination.format,
          path: `${PIPELINE_DESTINATION_FILE_ROOT}/${destination.destinationId}/telemetry.json`,
        },
      };
  }
};

export const renderDestinationExporters = (
  role: QueueRole,
  pipelineId: string,
  destinations: PipelineDestination[],
  config: CollectorRuntimeConfig,
  team: CollectorTeam | null,
  mode: DestinationCompilerMode,
  deliveryPolicy: DestinationDeliveryPolicy = 'persistent-exporter-queue',
) => {
  const exporterByName = new Map<string, string>();
  const exporterBySignal = new Map<string, Map<PipelineSignal, string>>();
  const metadata: CompiledDestinationMetadata[] = [];
  for (const destination of destinations) {
    const capability = DESTINATION_CAPABILITIES[destination.kind];
    const identityInput = {
      role,
      pipelineId,
      destinationId: destination.destinationId,
      destinationKind: destination.kind,
    } as const;
    const { runtimeId } = destinationRuntimeIdentity(identityInput);
    metadata.push({
      pipelineId,
      role,
      destinationId: destination.destinationId,
      runtimeId,
      name: destination.name,
      kind: destination.kind,
      enabled: destination.enabled,
      signals: destination.signals,
      ...capability,
    });
    if (!destination.enabled) continue;
    const transports = destinationTransports(
      identityInput,
      destination.signals,
      deliveryPolicy !== 'persistent-exporter-queue',
    );
    if (transports.length > 1) metadata[metadata.length - 1].transports = [];
    for (const transport of transports) {
      const rendered = renderDestination(
        destination,
        transport.runtimeId,
        config,
        team,
        mode,
        pipelineId,
      );
      if (transport.group == null)
        metadata[metadata.length - 1].deliveryComponentId = rendered.consumerId;
      if (transports.length > 1)
        metadata[metadata.length - 1].transports?.push({
          runtimeId: transport.runtimeId,
          deliveryComponentId: rendered.consumerId,
          signals: transport.signals,
        });
      addDestinationTelemetry(config, identityInput, transport.runtimeId);
      configureDestinationQueue({
        role,
        pipelineId,
        destination,
        group: transport.group,
        terminalResult: transport.terminalResult,
        config,
        exporterConfig: rendered.config,
      });
      config.exporters = {
        ...config.exporters,
        [rendered.exporterId]: rendered.config,
      };
      const consumer = rendered.consumerId ?? rendered.exporterId;
      if (transport.group == null)
        exporterByName.set(destination.name, consumer);
      const signalMap =
        exporterBySignal.get(destination.name) ??
        new Map<PipelineSignal, string>();
      for (const signal of transport.signals) signalMap.set(signal, consumer);
      exporterBySignal.set(destination.name, signalMap);
    }
  }
  return { exporterByName, exporterBySignal, metadata };
};
