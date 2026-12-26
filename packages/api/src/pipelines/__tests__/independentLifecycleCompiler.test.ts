import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';

describe('independent lifecycle destination routes', () => {
  it('renders one guarded downstream pipeline per exact destination', () => {
    const destinations = ['healthy', 'unavailable'].map((name, index) => ({
      destinationId: '60000000-0000-4000-8000-00000000000' + (index + 1),
      name,
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs'],
      endpoint: 'https://' + name + '.example.test:4318',
      authorization: { secretRef: { kind: 'env', name: 'TEST_OTLP_AUTH' } },
    }));
    const definition = parsePipelineDefinition(
      {
        schemaVersion: 1,
        version: 1,
        name: 'Independent gateway sinks',
        enabled: true,
        target: { role: 'gateway' },
        sources: [{ name: 'input', kind: 'otlp' }],
        processors: [{ preset: 'batch-memory' }, { preset: 'ecs/base-v1' }],
        routes: destinations.map(destination => ({
          from: 'input',
          to: destination.name,
        })),
        destinations,
      },
      'independent',
    );
    const compiled = compileCollectorConfig({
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
        targetRole: 'gateway',
      },
      pipelines: [{ id: 'independent', definition }],
      mode: 'delivery',
    });
    const connectorId = 'clicksec_lifecycle/pipe-independent';
    const routes = Object.fromEntries(
      destinations.map(destination => [
        destination.destinationId,
        'logs/pipe-independent-delivery-' + destination.destinationId,
      ]),
    );
    expect(
      new Map(Object.entries(compiled.config.connectors ?? {})).get(
        connectorId,
      ),
    ).toMatchObject({
      sink_pipelines: routes,
    });
    expect(compiled.config.service.pipelines).not.toHaveProperty(
      'logs/pipe-independent-delivery',
    );
    for (const destination of destinations) {
      const pipelineId =
        'logs/pipe-independent-delivery-' + destination.destinationId;
      expect(
        new Map(Object.entries(compiled.config.service.pipelines)).get(
          pipelineId,
        ),
      ).toEqual({
        receivers: [connectorId],
        processors: ['transform/pipe-independent-ecs-base-v1'],
        exporters: [
          'otlp_http/gateway-independent-' + destination.destinationId,
        ],
      });
    }
  });
});
