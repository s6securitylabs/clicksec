import type { ArchiveSignal } from '@/lake/archiveSignals';
import { deriveLakeLayout, type LakeOwner } from '@/lake/layout';

const OTLP_FIREHOSE_CONTRACT = 'clicksec-otlp-archive.v1';
const families = [
  { signal: 'logs', route: 'logs_v1', table: 'logs_otlp_v1' },
  { signal: 'traces', route: 'traces_v1', table: 'traces_otlp_v1' },
  {
    signal: 'metrics',
    route: 'metrics_gauge_v1',
    table: 'metrics_gauge_otlp_v1',
  },
  { signal: 'metrics', route: 'metrics_sum_v1', table: 'metrics_sum_otlp_v1' },
  {
    signal: 'metrics',
    route: 'metrics_histogram_v1',
    table: 'metrics_histogram_otlp_v1',
  },
  {
    signal: 'metrics',
    route: 'metrics_exponential_histogram_v1',
    table: 'metrics_exponential_histogram_otlp_v1',
  },
  {
    signal: 'metrics',
    route: 'metrics_summary_v1',
    table: 'metrics_summary_otlp_v1',
  },
] as const;
/** Producer, maintained Connect and readers share this server-owned vocabulary. */
export function deriveOtlpFirehoseLayouts(owner: LakeOwner) {
  const base = deriveLakeLayout(owner);
  return families.map(family =>
    Object.freeze({
      ...family,
      contract: OTLP_FIREHOSE_CONTRACT,
      teamToken: base.teamToken,
      pipelineToken: base.pipelineToken,
      namespace: `clicksec_${base.teamToken}_${base.pipelineToken}`,
      topic: `clicksec.${family.signal}.otlp.v1.${base.teamToken}.${base.pipelineToken}`,
      objectPrefix: `tenants/${base.teamToken}/pipelines/${base.pipelineToken}/${family.signal}/otlp-v1`,
      consumerGroup: `clicksec-${family.signal}-otlp-v1-${base.teamToken}-${base.pipelineToken}`,
    }),
  );
}
export function buildOtlpConnectSink(
  owner: LakeOwner,
  signal: ArchiveSignal,
  catalog: { catalogUri: string; warehouse: string },
) {
  const layouts = deriveOtlpFirehoseLayouts(owner).filter(
    layout => layout.signal === signal,
  );
  const first = layouts.at(0);
  if (first == null) throw new Error('Native archive signal is unsupported');
  const name = `clicksec-${signal}-otlp-v1-${first.teamToken}-${first.pipelineToken}`;
  const config: Record<string, string> = {
    'connector.class': 'org.apache.iceberg.connect.IcebergSinkConnector',
    'tasks.max': '1',
    topics: first.topic,
    'iceberg.tables': layouts
      .map(layout => `${layout.namespace}.${layout.table}`)
      .join(','),
    'iceberg.tables.dynamic-enabled': 'false',
    'iceberg.tables.auto-create-enabled': 'false',
    'iceberg.tables.evolve-schema-enabled': 'false',
    'iceberg.tables.schema-force-optional': 'true',
    'iceberg.tables.default-partition-by': 'event_day',
    'iceberg.catalog.type': 'rest',
    'iceberg.catalog.uri': catalog.catalogUri,
    'iceberg.catalog.warehouse': catalog.warehouse,
    'iceberg.catalog.header.X-Iceberg-Access-Delegation': 'remote-signing',
    'iceberg.catalog.s3.sse.type': 's3',
    'iceberg.control.commit.interval-ms': '1000',
    transforms: 'kafkaProvenance',
    'transforms.kafkaProvenance.type':
      'org.apache.kafka.connect.transforms.InsertField$Value',
    'transforms.kafkaProvenance.topic.field': '_kafka_topic',
    'transforms.kafkaProvenance.partition.field': '_kafka_partition',
    'transforms.kafkaProvenance.offset.field': '_kafka_offset',
  };
  if (signal === 'metrics') {
    config['iceberg.tables.route-field'] = 'signal_table';
    for (const layout of layouts)
      config[`iceberg.table.${layout.namespace}.${layout.table}.route-regex`] =
        `^${layout.route}$`;
  }
  return { name, config };
}
