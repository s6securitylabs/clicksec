import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';

describe('gateway lifecycle compiler wiring', () => {
  it('persists neutral logs before revision processing and preserves connector identity', () => {
    const definition = parsePipelineDefinition(
      {
        schemaVersion: 1,
        version: 4,
        name: 'Gateway logs',
        enabled: true,
        target: { role: 'gateway' },
        sources: [{ name: 'otlp-in', kind: 'otlp' }],
        processors: [{ preset: 'batch-memory' }, { preset: 'ecs/base-v1' }],
        routes: [{ from: 'otlp-in', to: 'clickhouse' }],
        destinations: [{ name: 'clickhouse', kind: 'clickhouse-team' }],
      },
      'gatewaylogs',
    );
    const compiled = compileCollectorConfig({
      team: {
        id: '507f1f77bcf86cd799439011',
        apiKey: 'not-rendered-here',
        collectorAuthenticationEnforced: false,
      },
      flags: {
        isAllInOneImage: false,
        isLocalAppMode: false,
        isDev: false,
        ingestionApiKey: '',
        isPromqlEnabled: false,
        enableDatadogReceiver: false,
        targetRole: 'gateway',
      },
      pipelines: [{ id: 'gatewaylogs', definition }],
      mode: 'delivery',
    });

    expect(
      compiled.config.connectors?.['clicksec_lifecycle/pipe-gatewaylogs'],
    ).toEqual({
      storage: 'file_storage/clicksec-lifecycle-gatewaylogs',
      team_id: '507f1f77bcf86cd799439011',
      pipeline_id: 'gatewaylogs',
      gateway_id: '${env:CLICKSEC_GATEWAY_ID}',
      incarnation: '${env:CLICKSEC_GATEWAY_INCARNATION}',
      max_pending_bytes: 268_435_456,
      max_pending_events: 10_000,
      revision: 4,
      sinks: ['fd08c809-58e8-5a5f-9c13-42ff7173d2fd'],
      sink_pipelines: {
        'fd08c809-58e8-5a5f-9c13-42ff7173d2fd':
          'logs/pipe-gatewaylogs-delivery-fd08c809-58e8-5a5f-9c13-42ff7173d2fd',
      },
    });
    expect(
      compiled.config.service.pipelines['logs/pipe-gatewaylogs'],
    ).toMatchObject({
      processors: ['memory_limiter'],
      exporters: ['clicksec_lifecycle/pipe-gatewaylogs'],
    });
    expect(
      compiled.config.service.pipelines[
        'logs/pipe-gatewaylogs-delivery-fd08c809-58e8-5a5f-9c13-42ff7173d2fd'
      ],
    ).toEqual({
      receivers: ['clicksec_lifecycle/pipe-gatewaylogs'],
      processors: ['transform/pipe-gatewaylogs-ecs-base-v1'],
      exporters: [
        'clickhouse/gateway-gatewaylogs-fd08c809-58e8-5a5f-9c13-42ff7173d2fd',
      ],
    });
    const lifecycleExporter =
      compiled.config.exporters?.[
        'clickhouse/gateway-gatewaylogs-fd08c809-58e8-5a5f-9c13-42ff7173d2fd'
      ];
    expect(lifecycleExporter).toEqual(
      expect.objectContaining({
        sending_queue: expect.objectContaining({
          enabled: true,
          wait_for_result: true,
        }),
      }),
    );
    expect(lifecycleExporter?.sending_queue).not.toHaveProperty('storage');
    expect(compiled.config.service.extensions).not.toContain(
      'file_storage/queue-gateway-gatewaylogs-fd08c809-58e8-5a5f-9c13-42ff7173d2fd',
    );
    expect(
      compiled.config.extensions['file_storage/clicksec-lifecycle-gatewaylogs'],
    ).toEqual(expect.objectContaining({ fsync: true, recreate: false }));
    expect(compiled.config.service.extensions).toContain(
      'file_storage/clicksec-lifecycle-gatewaylogs',
    );
    expect(compiled.requiredComponents.connectors).toContain(
      'clicksec_lifecycle',
    );
  });

  it('does not claim lifecycle support for edge or preview pipelines', () => {
    const edge = compileCollectorConfig({
      team: {
        id: '507f1f77bcf86cd799439011',
        apiKey: '',
        collectorAuthenticationEnforced: false,
      },
      flags: {
        isAllInOneImage: false,
        isLocalAppMode: false,
        isDev: false,
        ingestionApiKey: '',
        isPromqlEnabled: false,
        enableDatadogReceiver: false,
        targetRole: 'edge',
      },
      pipelines: [],
      mode: 'delivery',
    });
    expect(edge.requiredComponents.connectors).not.toContain(
      'clicksec_lifecycle',
    );
  });

  it('keeps buffered file delivery outside the terminal receipt path', () => {
    const definition = parsePipelineDefinition(
      {
        schemaVersion: 1,
        version: 1,
        name: 'Buffered file logs',
        enabled: true,
        target: { role: 'gateway' },
        sources: [{ name: 'otlp-in', kind: 'otlp' }],
        processors: [],
        routes: [{ from: 'otlp-in', to: 'file-out' }],
        destinations: [
          {
            destinationId: '60000000-0000-4000-8000-000000000001',
            name: 'file-out',
            kind: 'file',
            enabled: true,
            signals: ['logs'],
            format: 'json',
          },
        ],
      },
      'buffered-file',
    );
    const compiled = compileCollectorConfig({
      team: {
        id: '507f1f77bcf86cd799439011',
        apiKey: 'not-rendered-here',
        collectorAuthenticationEnforced: false,
      },
      flags: {
        isAllInOneImage: false,
        isLocalAppMode: false,
        isDev: false,
        ingestionApiKey: '',
        isPromqlEnabled: false,
        enableDatadogReceiver: false,
        targetRole: 'gateway',
      },
      pipelines: [{ id: 'buffered-file', definition }],
      mode: 'delivery',
    });

    expect(compiled.config.connectors).not.toHaveProperty(
      'clicksec_lifecycle/pipe-buffered-file',
    );
    expect(
      compiled.config.service.pipelines['logs/pipe-buffered-file'].exporters,
    ).not.toContain('clicksec_lifecycle/pipe-buffered-file');
  });
});
