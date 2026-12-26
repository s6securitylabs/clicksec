import { deriveOtlpFirehoseLayouts } from '@/lake/otlpFirehoseLayout';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { assertManagedConfigContract } from '@/pipelines/managedConfigContract';
import { parsePipelineDefinition } from '@/pipelines/schema';

const team = {
  id: '64b000000000000000000001',
  apiKey: 'owned',
  collectorAuthenticationEnforced: false,
};
const id = '64b000000000000000000002';
const destination = {
  destinationId: '70000000-0000-4000-8000-000000000011',
  name: 'archive',
  kind: 'lake-firehose',
  enabled: true,
  signals: ['logs', 'traces', 'metrics'],
  brokers: ['tls://kafka.example.test:9093'],
  sasl: {
    mechanism: 'scram_sha_512',
    username: 'archive',
    password: { secretRef: { kind: 'env', name: 'LAKE_PASSWORD' } },
  },
};
describe('independent lake product destination', () => {
  it('generates an owned archive encoder and bounded maintained Kafka transport for every signal', () => {
    const definition = parsePipelineDefinition(
      {
        schemaVersion: 1,
        version: 1,
        name: 'lake',
        enabled: true,
        target: { role: 'gateway' },
        sources: [{ name: 'incoming', kind: 'otlp' }],
        processors: [],
        routes: [{ from: 'incoming', to: 'archive' }],
        destinations: [destination],
      },
      id,
    );
    const result = compileCollectorConfig({
      team,
      mode: 'delivery',
      flags: {
        targetRole: 'gateway',
        ingestionApiKey: '',
        isAllInOneImage: false,
        isLocalAppMode: false,
        isDev: false,
        isPromqlEnabled: false,
        enableDatadogReceiver: false,
      },
      pipelines: [{ id, definition }],
    });
    const connector = Object.keys(result.config.connectors ?? {}).find(x =>
      x.startsWith('clicksec_archive/'),
    )!;
    expect(connector).toBeTruthy();
    expect(
      new Map(Object.entries(result.config.connectors ?? {})).get(connector),
    ).toMatchObject({
      team_id: team.id,
      pipeline_id: id,
      max_records: 10000,
    });
    expect(
      result.config.service.pipelines[`logs/pipe-${id}`].exporters,
    ).toEqual([`clicksec_lifecycle/pipe-${id}`]);
    expect(
      result.config.service.pipelines[
        `logs/pipe-${id}-delivery-${destination.destinationId}`
      ].exporters,
    ).toContain(connector);
    for (const signal of ['traces', 'metrics'])
      expect(
        new Map(Object.entries(result.config.service.pipelines)).get(
          `${signal}/pipe-${id}`,
        )?.exporters,
      ).toContain(`${connector}-nonlogs`);
    const transport = Object.keys(result.config.exporters ?? {}).find(x =>
      x.startsWith(`kafka/gateway-${id}-`),
    )!;
    expect(
      new Map(Object.entries(result.config.exporters ?? {})).get(transport),
    ).toMatchObject({
      logs: {
        encoding: 'raw',
        topic: deriveOtlpFirehoseLayouts({
          teamId: team.id,
          pipelineId: id,
        }).at(0)!.topic,
        topic_from_metadata_key: 'clicksec-archive-topic',
        message_key_from_metadata_key: 'clicksec-archive-key',
      },
      include_metadata_keys: ['clicksec-archive-topic', 'clicksec-archive-key'],
      sending_queue: { wait_for_result: true, block_on_overflow: true },
    });
    expect(result.requiredComponents.connectors).toContain('clicksec_archive');
    expect(result.requiredComponents.exporters).toContain('kafka');
    expect(() =>
      assertManagedConfigContract(result.config, result.config),
    ).not.toThrow();
  });
  it('rejects user-supplied topics and namespace overrides', () => {
    expect(() =>
      parsePipelineDefinition(
        {
          schemaVersion: 1,
          version: 1,
          name: 'lake',
          enabled: true,
          target: { role: 'gateway' },
          sources: [{ name: 'incoming', kind: 'otlp' }],
          processors: [],
          routes: [{ from: 'incoming', to: 'archive' }],
          destinations: [
            {
              ...destination,
              topics: { logs: 'foreign' },
              namespace: 'foreign',
            },
          ],
        },
        id,
      ),
    ).toThrow();
  });
});
