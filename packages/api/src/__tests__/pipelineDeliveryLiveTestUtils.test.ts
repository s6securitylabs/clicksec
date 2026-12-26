import {
  compiledDestinationRuntimeId,
  definition,
  otlpId,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { destinationRuntimeIdentity } from '@/pipelines/destinationRuntimeIdentity';

describe('pipeline delivery live fixture identities', () => {
  it('uses the canonical compiled runtime ID for the retry exporter', () => {
    const pipelineId = 'retry-overflow-live';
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
        targetRole: 'edge',
      },
      pipelines: [{ id: pipelineId, definition: definition(4318) }],
      mode: 'delivery',
    });
    const canonical = destinationRuntimeIdentity({
      role: 'edge',
      pipelineId,
      destinationId: otlpId,
      destinationKind: 'otlp-http',
    }).runtimeId;

    expect(compiledDestinationRuntimeId(compiled, otlpId)).toBe(canonical);
    expect(compiled.meta.destinations).toContainEqual(
      expect.objectContaining({ destinationId: otlpId, runtimeId: canonical }),
    );
  });
});
