import { compileCollectorConfig } from '@/pipelines/compiler';
import { assertManagedConfigContract } from '@/pipelines/managedConfigContract';
import { parsePipelineDefinition } from '@/pipelines/schema';

const compile = (role: 'edge' | 'gateway' = 'gateway', conditional = true) =>
  compileCollectorConfig({
    team: {
      id: '507f1f77bcf86cd799439011',
      apiKey: 'test-key',
      collectorAuthenticationEnforced: true,
    },
    flags: {
      isAllInOneImage: false,
      isLocalAppMode: false,
      isDev: false,
      ingestionApiKey: '',
      isPromqlEnabled: false,
      enableDatadogReceiver: false,
      targetRole: role,
    },
    pipelines: [
      {
        id: 'route-test',
        definition: parsePipelineDefinition({
          schemaVersion: 1,
          version: 1,
          name: 'Route test',
          enabled: true,
          target: { role },
          sources: [{ name: 'in', kind: 'otlp' }],
          processors: [
            {
              preset: 'enrich/static',
              attributes: [{ key: 'event.category', value: 'changed' }],
            },
          ],
          destinations: ['a', 'b'].map((name, index) => ({
            destinationId: `60000000-0000-4000-8000-00000000000${index + 1}`,
            name,
            kind: 'otlp-http',
            endpoint: 'managed-gateway',
            enabled: true,
            signals: ['logs'],
          })),
          routes: [
            {
              from: 'in',
              to: 'a',
              ...(conditional
                ? {
                    when: {
                      scope: 'record',
                      attribute: 'event.category',
                      values: ['auth'],
                    },
                    continueMatching: false,
                  }
                : {}),
            },
            { from: 'in', to: 'b' },
          ],
        }),
      },
    ],
    mode: 'delivery',
  });

describe('typed conditional Collector wiring', () => {
  it('persists lifecycle routing independently of revision processing', () => {
    const { config } = compile();
    expect(
      config.connectors?.['clicksec_lifecycle/pipe-route-test'].routes,
    ).toEqual([
      {
        sink: '60000000-0000-4000-8000-000000000001',
        when: {
          scope: 'record',
          attribute: 'event.category',
          values: ['auth'],
        },
        stop: true,
      },
      { sink: '60000000-0000-4000-8000-000000000002', stop: false },
    ]);
    expect(config.service.pipelines['logs/pipe-route-test'].processors).toEqual(
      [],
    );
  });
  it('stamps identity once before destination branch filtering on edge', () => {
    const { config } = compile('edge');
    const ingress = config.service.pipelines['logs/pipe-route-test'];
    expect(ingress.processors).toEqual([
      'transform/clicksec-event-id-pipe-route-test',
    ]);
    expect(ingress.exporters).toEqual(['forward/pipe-route-test-in-logs']);
    const filters = Object.entries(config.processors ?? {}).filter(([id]) =>
      id.startsWith('filter/pipe-route-test-route-'),
    );
    expect(filters).toHaveLength(2);
    expect(filters[1][1]).toEqual({
      error_mode: 'propagate',
      log_conditions: [
        'not ((true and not ((log.attributes["event.category"] == "auth"))))',
      ],
    });
  });
  it('guards the final merged conditional branches and membership rules', () => {
    for (const role of ['edge', 'gateway'] as const) {
      const { config } = compile(role);
      const changed = structuredClone(config);
      changed.connectors![
        Object.keys(changed.connectors!).find(id =>
          id.includes('pipe-route-test'),
        )!
      ] = { unexpected: true };
      expect(() => assertManagedConfigContract(config, changed)).toThrow(
        'Managed configuration conflict',
      );
    }
  });
});
