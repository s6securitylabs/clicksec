import { deriveLakeLayout } from '@/lake/layout';
import {
  buildOtlpConnectSink,
  deriveOtlpFirehoseLayouts,
} from '@/lake/otlpFirehoseLayout';
const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
};
describe('native OTLP independent firehose ownership', () => {
  it('isolates every pipeline consumer and static metric family from the historical flat family', () => {
    const layouts = deriveOtlpFirehoseLayouts(owner);
    const other = deriveOtlpFirehoseLayouts({
      ...owner,
      pipelineId: '64b000000000000000000003',
    });
    expect(layouts).toHaveLength(7);
    expect(new Set(layouts.map(x => x.table)).size).toBe(7);
    expect(new Set(layouts.map(x => x.topic)).size).toBe(3);
    expect(layouts.every(x => x.topic.includes('.otlp.v1.'))).toBe(true);
    expect(layouts[0].topic).not.toBe(deriveLakeLayout(owner).topic);
    expect(layouts[0].namespace).not.toBe(other[0].namespace);
    expect(layouts[0].topic).not.toBe(other[0].topic);
  });
  it('uses maintained static table routing and physical Kafka provenance without caller namespace control', () => {
    const sink = buildOtlpConnectSink(owner, 'metrics', {
      catalogUri: 'https://catalog.example.test/catalog',
      warehouse: 'owned-warehouse',
    });
    expect(sink.config['iceberg.tables'].split(',')).toHaveLength(5);
    expect(sink.config['iceberg.tables.dynamic-enabled']).toBe('false');
    expect(sink.config['iceberg.tables.evolve-schema-enabled']).toBe('false');
    expect(sink.config['iceberg.tables.auto-create-enabled']).toBe('false');
    expect(sink.config['iceberg.tables.route-field']).toBe('signal_table');
    expect(sink.config['transforms.kafkaProvenance.type']).toBe(
      'org.apache.kafka.connect.transforms.InsertField$Value',
    );
    expect(sink.config['transforms.kafkaProvenance.offset.field']).toBe(
      '_kafka_offset',
    );
    expect(sink.config['iceberg.catalog.s3.sse.type']).toBe('s3');
    expect(sink.config).not.toHaveProperty(
      'iceberg.tables.dynamic-route-field',
    );
  });
});
