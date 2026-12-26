import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';
import {
  type Capture,
  runCollector,
} from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
const live = binary ? describe : describe.skip;
const team = {
  id: '507f1f77bcf86cd799439011',
  apiKey: 'managed-baseline-proof-key',
  collectorAuthenticationEnforced: true,
};
const writer = {
  teamId: team.id,
  endpoint: 'tcp://127.0.0.1:9000',
  database: 'owned_team',
  username: 'writer',
  password: 'private-fixture-password',
};
const flags = {
  isAllInOneImage: false,
  isLocalAppMode: false,
  isDev: false,
  ingestionApiKey: '',
  isPromqlEnabled: false,
  enableDatadogReceiver: false,
  targetRole: 'gateway' as const,
};
const records = (captures: Capture[], sink: string) =>
  captures
    .filter(item => item.path === `/${sink}/v1/logs`)
    .flatMap(item => item.payload.resourceLogs ?? [])
    .flatMap(item => item.scopeLogs ?? [])
    .flatMap(item => item.logRecords ?? []);

live('verified managed baseline on the pinned Collector', () => {
  jest.setTimeout(120000);
  it('exports trusted transport identity through maintained normalization', async () => {
    const { config } = compileCollectorConfig({
      team,
      writer,
      flags,
      pipelines: [],
      mode: 'delivery',
    });
    const captures = await runCollector(
      binary!,
      config,
      team.apiKey,
      undefined,
      async fixture => {
        await fixture.send('baseline-onboarding', {
          'clicksec.team_id': 'forged-team',
          'clicksec.event_id': 'forged-id',
          'clicksec.event_id_version': 'forged-version',
          'clicksec.pipeline_id': 'forged-pipeline',
          'clicksec.replay_command_id': 'forged-replay',
        });
        await fixture.waitFor(
          () => records(fixture.captures, 'baseline').length === 1,
          'managed baseline',
        );
        await fixture.drain();
      },
    );
    expect(records(captures, 'baseline')).toHaveLength(1);
    const values = Object.fromEntries(
      records(captures, 'baseline')[0].attributes!.map(item => [
        item.key,
        item.value.stringValue,
      ]),
    );
    expect(values['clicksec.team_id']).toBe(team.id);
    expect(values['clicksec.pipeline_id']).toBe(`clicksec-baseline-${team.id}`);
    expect(values['clicksec.event_id_version']).toBe(
      'clicksec.transport-id.v0',
    );
    expect(values['clicksec.event_id']).toMatch(/^[a-f0-9]{64}$/);
    expect(values['clicksec.replay_command_id']).toBeUndefined();
  });

  it('delivers installed managed OTLP exclusively without baseline double fanout', async () => {
    const definition = parsePipelineDefinition({
      schemaVersion: 1,
      version: 1,
      name: 'Managed replacement',
      enabled: true,
      target: { role: 'gateway' },
      sources: [{ name: 'in', kind: 'otlp' }],
      processors: [],
      destinations: [
        {
          destinationId: '60000000-0000-4000-8000-000000000001',
          name: 'out',
          kind: 'otlp-http',
          endpoint: 'managed-gateway',
          enabled: true,
          signals: ['logs'],
        },
      ],
      routes: [{ from: 'in', to: 'out' }],
    });
    const compiled = compileCollectorConfig({
      team,
      writer,
      flags,
      pipelines: [{ id: 'managed-onboarding', definition }],
      mode: 'delivery',
    });
    const captures = await runCollector(
      binary!,
      compiled.config,
      team.apiKey,
      compiled.meta.destinations[0].runtimeId,
      async fixture => {
        await fixture.send('managed-onboarding');
        await fixture.waitFor(
          () => records(fixture.captures, 'managed').length === 1,
          'managed exclusive delivery',
        );
        await fixture.drain();
      },
    );
    expect(records(captures, 'baseline')).toHaveLength(0);
    expect(records(captures, 'managed')).toHaveLength(1);
    expect(records(captures, 'managed')[0].attributes).toEqual(
      expect.arrayContaining([
        {
          key: 'clicksec.event_id_version',
          value: { stringValue: 'clicksec.event-id.v1' },
        },
        {
          key: 'clicksec.pipeline_id',
          value: { stringValue: 'managed-onboarding' },
        },
      ]),
    );
  });

  it('rejects additional custom ingress that bypasses its trusted baseline stamp', async () => {
    const { config } = compileCollectorConfig({
      team,
      writer,
      flags,
      pipelines: [],
      mode: 'delivery',
    });
    await runCollector(
      binary!,
      config,
      team.apiKey,
      undefined,
      async () => {
        throw new Error('Guard must reject before ingestion');
      },
      {
        service: {
          pipelines: {
            'logs/forged-baseline': {
              receivers: ['otlp/hyperdx'],
              processors: [],
              exporters: ['otlp_http/baseline-capture-0'],
            },
          },
        },
      },
      true,
    );
  });
});
