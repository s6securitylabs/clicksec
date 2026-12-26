import { deriveOtlpFirehoseLayouts } from '@/lake/otlpFirehoseLayout';
import type { CollectorTeam } from '@/pipelines/baseline';
import { collectorLiteral } from '@/pipelines/collectorLiterals';
import type { CollectorRuntimeConfig } from '@/pipelines/compilerConfig';
import type { PipelineDestination } from '@/pipelines/destinations';

/** One typed OTLP record becomes one JSON message for maintained Connect. */
export function renderLakeDestination(
  destination: Extract<PipelineDestination, { kind: 'lake-firehose' }>,
  exporterId: string,
  pipelineId: string,
  config: CollectorRuntimeConfig,
  team: CollectorTeam | null,
) {
  if (team?.id == null)
    throw new Error('Independent archive requires authenticated ownership');
  const layout = deriveOtlpFirehoseLayouts({ teamId: team.id, pipelineId }).at(
    0,
  )!;
  const consumerId = exporterId.replace(/^kafka\//, 'clicksec_archive/');
  config.connectors = {
    ...config.connectors,
    [consumerId]: {
      team_id: team.id,
      pipeline_id: pipelineId,
      max_records: 10000,
      max_bytes: 33554432,
      max_record_bytes: 524288,
    },
  };
  config.service.pipelines = {
    ...config.service.pipelines,
    [`logs/pipe-${pipelineId}-lake-${destination.destinationId}${exporterId.endsWith('-nonlogs') ? '-nonlogs' : ''}`]:
      {
        receivers: [consumerId],
        exporters: [exporterId],
      },
  };
  const mechanisms = {
    plain: 'PLAIN',
    scram_sha_256: 'SCRAM-SHA-256',
    scram_sha_512: 'SCRAM-SHA-512',
  } as const;
  return {
    exporterId,
    consumerId,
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
                mechanism: mechanisms[destination.sasl.mechanism],
                username: collectorLiteral(destination.sasl.username),
                password: `\${env:${destination.sasl.password.secretRef.name}}`,
              },
            },
          }),
      logs: {
        encoding: 'raw',
        topic: layout.topic,
        topic_from_metadata_key: 'clicksec-archive-topic',
        message_key_from_metadata_key: 'clicksec-archive-key',
      },
      include_metadata_keys: ['clicksec-archive-topic', 'clicksec-archive-key'],
      producer: { required_acks: -1, max_message_bytes: 1048576 },
    },
  };
}
