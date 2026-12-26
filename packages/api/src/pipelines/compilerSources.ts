import { createHash } from 'node:crypto';

import { collectorLiteral } from '@/pipelines/collectorLiterals';
import type { PipelineSource } from '@/pipelines/schema';

export const sourceSignal = (source: PipelineSource): 'logs' | 'metrics' =>
  source.kind === 'hostmetrics' || source.kind === 'kubernetes'
    ? 'metrics'
    : 'logs';

export const sourceComponent = (source: PipelineSource) => {
  switch (source.kind) {
    case 'filelog':
      return 'file_log';
    case 'hostmetrics':
      return 'host_metrics';
    case 'kubernetes':
      return source.mode === 'cluster' ? 'k8s_cluster' : 'kubelet_stats';
    case 'webhook':
      return 'webhook_event';
    case 'windowseventlog':
      return 'windows_event_log';
    default:
      return source.kind;
  }
};

const kafkaSaslMechanism = (
  mechanism: NonNullable<
    Extract<PipelineSource, { kind: 'kafka' }>['sasl']
  >['mechanism'],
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

export const renderSource = (
  source: PipelineSource,
  owner?: { teamId: string; pipelineId: string },
): Record<string, unknown> => {
  switch (source.kind) {
    case 'syslog':
      return {
        [source.protocol]: {
          listen_address: `0.0.0.0:${source.listenPort}`,
        },
        protocol: source.format,
      };
    case 'filelog':
      if (!owner?.teamId || !owner.pipelineId)
        throw new Error(
          'File source requires authoritative pipeline ownership',
        );
      return {
        include: source.include.map(collectorLiteral),
        start_at: source.startAt ?? 'end',
        include_file_path: true,
        storage: `file_storage/source-${createHash('sha256')
          .update(
            JSON.stringify([
              'clicksec.file-cursor.v1',
              owner.teamId,
              owner.pipelineId,
              source.name,
            ]),
          )
          .digest('hex')}`,
      };
    case 'journald':
      return { units: source.units.map(collectorLiteral) };
    case 'windowseventlog':
      return { channel: collectorLiteral(source.channel) };
    case 'kafka':
      if (!owner?.teamId || !owner.pipelineId)
        throw new Error(
          'Kafka source requires authoritative pipeline ownership',
        );
      return {
        group_id: `clicksec-source-${createHash('sha256')
          .update(
            JSON.stringify([
              'clicksec.kafka-consumer.v1',
              owner.teamId,
              owner.pipelineId,
              source.name,
            ]),
          )
          .digest('hex')}`,
        brokers: source.brokers.map(collectorLiteral),
        logs: {
          topics: [collectorLiteral(source.topic)],
          encoding: source.encoding ?? 'otlp_proto',
        },
        initial_offset: source.initialOffset ?? 'latest',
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
        ...(source.tls == null
          ? {}
          : {
              tls: {
                insecure: false,
                insecure_skip_verify: false,
                min_version: '1.2',
                ...(source.tls.ca == null
                  ? {}
                  : { ca_pem: `\${env:${source.tls.ca.secretRef.name}}` }),
                ...(source.tls.client == null
                  ? {}
                  : {
                      cert_pem: `\${env:${source.tls.client.certificate.secretRef.name}}`,
                      key_pem: `\${env:${source.tls.client.key.secretRef.name}}`,
                    }),
              },
            }),
        ...(source.sasl == null
          ? {}
          : {
              auth: {
                sasl: {
                  mechanism: kafkaSaslMechanism(source.sasl.mechanism),
                  username: collectorLiteral(source.sasl.username),
                  password: `\${env:${source.sasl.password.secretRef.name}}`,
                },
              },
            }),
      };
    case 'webhook':
      return {
        endpoint: `0.0.0.0:${source.listenPort}`,
        path: collectorLiteral(source.path),
      };
    case 'kubernetes':
      return source.mode === 'cluster'
        ? // The Collector's own default is 60 s since 0.167.0. We keep 10 s.
          { auth_type: 'serviceAccount', collection_interval: '10s' }
        : {
            auth_type: 'serviceAccount',
            endpoint: 'https://${env:K8S_NODE_NAME}:10250',
            insecure_skip_verify: false,
            ca_file: '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt',
          };
    case 'hostmetrics':
      return {
        collection_interval: '30s',
        scrapers: Object.fromEntries(
          source.scrapers.map(scraper => [scraper, {}]),
        ),
      };
    case 'otlp':
      return {};
  }
};
