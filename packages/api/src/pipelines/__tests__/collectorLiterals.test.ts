import { buildBaseline } from '@/pipelines/baseline';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { renderSource } from '@/pipelines/compilerSources';
import { parsePipelineDefinition } from '@/pipelines/schema';

it('escapes managed writer literals for the Collector resolver without changing environment references', () => {
  const writer = {
    teamId: '507f1f77bcf86cd799439011',
    endpoint: 'tcp://host:9000?tag=$x',
    database: 'database${env:OTHER}',
    username: '$user',
    password: 'p$$q${env:SECRET}',
  };
  const flags = {
    isAllInOneImage: false,
    isLocalAppMode: false,
    isDev: false,
    ingestionApiKey: '',
    isPromqlEnabled: false,
    enableDatadogReceiver: false,
  };
  const compiled = buildBaseline({ team: null, flags, writer });
  for (const id of ['clickhouse', 'clickhouse/rrweb'])
    expect(Reflect.get(compiled.exporters ?? {}, id)).toMatchObject({
      ttl: '0s',
      endpoint: 'tcp://host:9000?tag=$$x',
      database: 'database$${env:OTHER}',
      username: '$$user',
      password: 'p$$$$q$${env:SECRET}',
    });
  expect(
    buildBaseline({ team: null, flags }).exporters?.clickhouse.password,
  ).toBe('${env:CLICKHOUSE_PASSWORD}');
  expect(
    buildBaseline({
      team: {
        id: writer.teamId,
        apiKey: 'literal${env:SECRET}',
        collectorAuthenticationEnforced: true,
      },
      flags,
    }).extensions['bearertokenauth/hyperdx'].tokens,
  ).toEqual(['literal$${env:SECRET}']);
});

it('escapes caller source and destination literals while preserving explicit secret references', () => {
  expect(
    renderSource(
      {
        name: 'in',
        kind: 'filelog',
        include: ['/var/log/dollars$$.log'],
      },
      { teamId: 'team', pipelineId: 'literals' },
    ),
  ).toMatchObject({ include: ['/var/log/dollars$$$$.log'] });
  expect(
    renderSource(
      {
        name: 'in',
        kind: 'kafka',
        brokers: ['broker:9092'],
        topic: 'dollars$$',
        sasl: {
          mechanism: 'plain',
          username: 'user$$',
          password: { secretRef: { kind: 'env', name: 'EXPLICIT_TOKEN' } },
        },
      },
      { teamId: 'team', pipelineId: 'literals' },
    ),
  ).toMatchObject({
    logs: { topics: ['dollars$$$$'] },
    auth: { sasl: { username: 'user$$$$', password: '${env:EXPLICIT_TOKEN}' } },
  });
  const definition = parsePipelineDefinition({
    schemaVersion: 1,
    version: 1,
    name: 'Literals',
    enabled: true,
    target: { role: 'edge' },
    sources: [{ name: 'in', kind: 'otlp' }],
    processors: [],
    routes: [{ from: 'in', to: 'out' }],
    destinations: [
      {
        name: 'out',
        kind: 'otlp-http',
        destinationId: '60000000-0000-4000-8000-000000000001',
        signals: ['logs'],
        enabled: true,
        endpoint: 'https://example.test/${env:SECRET}',
        authorization: { secretRef: { kind: 'env', name: 'EXPLICIT_TOKEN' } },
      },
    ],
  });
  const { config } = compileCollectorConfig({
    team: { id: 'team', apiKey: 'key', collectorAuthenticationEnforced: true },
    flags: {
      isAllInOneImage: false,
      isLocalAppMode: false,
      isDev: false,
      ingestionApiKey: '',
      isPromqlEnabled: false,
      enableDatadogReceiver: false,
      targetRole: 'edge',
    },
    mode: 'delivery',
    pipelines: [{ id: 'literal-test', definition }],
  });
  expect(
    config.exporters![
      'otlp_http/edge-literal-test-60000000-0000-4000-8000-000000000001'
    ],
  ).toMatchObject({
    endpoint: 'https://example.test/$${env:SECRET}',
    headers: { authorization: '${env:EXPLICIT_TOKEN}' },
  });
});
