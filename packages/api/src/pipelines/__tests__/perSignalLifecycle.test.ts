import { selectPipelineLifecycleMutation } from '@/lifecycle/pipelineLifecycleMutationSelector';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { supportsDurableLifecycleDelivery } from '@/pipelines/lifecycleDeliveryPolicy';
import { parsePipelineDefinition } from '@/pipelines/schema';

const team = {
  id: '64b000000000000000000001',
  apiKey: 'owned',
  collectorAuthenticationEnforced: false,
};
const id = '64b000000000000000000002';
const destinationId = '70000000-0000-4000-8000-000000000011';
const definition = () =>
  parsePipelineDefinition(
    {
      schemaVersion: 1,
      version: 1,
      name: 'Mixed signals',
      enabled: true,
      target: { role: 'gateway' },
      sources: [{ name: 'incoming', kind: 'otlp' }],
      processors: [{ preset: 'batch-memory' }],
      routes: [{ from: 'incoming', to: 'hot' }],
      destinations: [
        {
          destinationId,
          name: 'hot',
          kind: 'clickhouse',
          enabled: true,
          signals: ['logs', 'traces', 'metrics'],
        },
      ],
    },
    id,
  );
const compile = () =>
  compileCollectorConfig({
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
    pipelines: [{ id, definition: definition() }],
  });
describe('per-signal durable log admission', () => {
  it('durably gates gateway OTLP logs independently of trace and metric destinations', () => {
    expect(supportsDurableLifecycleDelivery(definition())).toBe(true);
    const config = compile().config;
    expect(config.service.pipelines[`logs/pipe-${id}`].exporters).toEqual([
      `clicksec_lifecycle/pipe-${id}`,
    ]);
    const delivery =
      config.service.pipelines[`logs/pipe-${id}-delivery-${destinationId}`];
    expect(delivery.processors).not.toContain('batch');
    const logs = delivery.exporters[0];
    const traces = config.service.pipelines[`traces/pipe-${id}`].exporters[0];
    const metrics = config.service.pipelines[`metrics/pipe-${id}`].exporters[0];
    expect(logs).not.toBe(traces);
    expect(metrics).toBe(traces);
    expect(config.exporters?.[logs]?.sending_queue).toMatchObject({
      wait_for_result: true,
    });
    expect(config.exporters?.[logs]?.sending_queue).not.toHaveProperty(
      'storage',
    );
    expect(config.exporters?.[traces]?.sending_queue).toMatchObject({
      storage: expect.any(String),
    });
    expect(config.exporters?.[traces]?.sending_queue).not.toHaveProperty(
      'wait_for_result',
    );
    expect(
      config.processors?.[`transform/clicksec-event-id-pipe-${id}-traces`],
    ).toBeDefined();
  });
  it('refuses a whole mixed-signal mutation until every signal has lifecycle receipts', () => {
    const pipeline = definition();
    expect(
      selectPipelineLifecycleMutation({
        teamId: team.id,
        pipelineId: id,
        kind: 'disable',
        before: pipeline,
        after: { ...pipeline, enabled: false },
        agents: [],
        now: new Date(),
      }),
    ).toEqual({
      status: 'unsupported',
      reason: 'non-log-lifecycle-not-admitted',
    });
  });
  it('requires every intended log sink to have terminal result support', () => {
    const pipeline = definition();
    const unsupported = {
      destinationId: '70000000-0000-4000-8000-000000000012',
      name: 'object',
      kind: 's3' as const,
      enabled: true,
      signals: ['logs'] as const,
      region: 'us-east-1',
      bucket: 'archive',
      prefix: 'logs',
    };
    expect(
      supportsDurableLifecycleDelivery({
        ...pipeline,
        destinations: [
          ...pipeline.destinations,
          { ...unsupported, signals: ['logs'] },
        ],
        routes: [...pipeline.routes, { from: 'incoming', to: 'object' }],
      }),
    ).toBe(false);
    expect(
      supportsDurableLifecycleDelivery({
        ...pipeline,
        target: { role: 'edge' },
      }),
    ).toBe(false);
  });
});
