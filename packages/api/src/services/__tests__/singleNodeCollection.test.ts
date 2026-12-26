import {
  parsePipelineDefinition,
  type PipelineDefinition,
} from '@/pipelines/schema';
import {
  assertSupportedCollection,
  collectionSettingsMessage,
  singleNodeCollectionEnabled,
} from '@/services/singleNodeCollection';

const definition = () =>
  parsePipelineDefinition({
    schemaVersion: 1,
    version: 1,
    name: 'Linux application logs',
    enabled: true,
    target: { role: 'edge' },
    sources: [{ name: 'input', kind: 'otlp' }],
    processors: [
      {
        preset: 'enrich/static',
        attributes: [{ key: 'environment', value: 'test' }],
      },
    ],
    routes: [{ from: 'input', to: 'gateway' }],
    destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
  });

describe('supported single-node collection', () => {
  const keys = [
    'CLICKSEC_SUPPORTED_PROFILE',
    'CLICKSEC_EVALUATION_PREVIEW',
    'CLICKSEC_COLLECTION_ENABLED',
  ] as const;
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  afterEach(() => {
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  it('needs the explicit collection capability and protected preview profile', () => {
    for (const key of keys) delete process.env[key];
    process.env.CLICKSEC_COLLECTION_ENABLED = 'true';
    expect(singleNodeCollectionEnabled()).toBe(false);
    process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
    expect(singleNodeCollectionEnabled()).toBe(false);
    process.env.CLICKSEC_EVALUATION_PREVIEW = 'true';
    expect(singleNodeCollectionEnabled()).toBe(true);
    delete process.env.CLICKSEC_COLLECTION_ENABLED;
    expect(singleNodeCollectionEnabled()).toBe(false);
  });
  it('accepts the existing OTLP edge-to-managed-gateway log compiler contract', () => {
    expect(() => assertSupportedCollection(definition())).not.toThrow();
  });
  it('rejects adapters, gateway authoring, other sinks/signals, credentials and conditional routing', () => {
    const changes: Array<(value: PipelineDefinition) => void> = [
      value => {
        value.target.role = 'gateway';
      },
      value => {
        value.sources = [
          { name: 'input', kind: 'filelog', include: ['/var/log/*.log'] },
        ];
      },
      value => {
        value.sources.push({ name: 'other', kind: 'otlp' });
      },
      value => {
        value.destinations[0] = {
          ...value.destinations[0],
          kind: 'clickhouse',
        };
      },
      value => {
        value.destinations[0] = {
          ...value.destinations[0],
          kind: 'otlp-http',
          endpoint: 'https://example.test',
        };
      },
      value => {
        value.destinations[0].signals = ['logs', 'traces'];
      },
      value => {
        value.destinations[0].enabled = false;
      },
      value => {
        value.destinations[0] = {
          ...value.destinations[0],
          kind: 'otlp-http',
          endpoint: 'managed-gateway',
          authorization: { secretRef: { kind: 'env', name: 'EXAMPLE' } },
        };
      },
      value => {
        value.routes[0].when = {
          scope: 'record',
          attribute: 'app',
          values: ['selected'],
        };
      },
    ];
    for (const change of changes) {
      const value = definition();
      change(value);
      expect(() => assertSupportedCollection(value)).toThrow(
        collectionSettingsMessage,
      );
    }
  });
});
