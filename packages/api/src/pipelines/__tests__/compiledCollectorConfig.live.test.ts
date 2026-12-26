import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';

/**
 * Validates compiled configurations with the pinned Collector binary itself.
 *
 * Unit tests assert what the compiler renders; only the Collector knows
 * whether it will load. On 2026-09-25 a managed pipeline carrying traces or
 * metrics rendered transform keys v0.167.0 rejects, and the live edge
 * stopped collecting entirely while every unit suite passed.
 *
 * Opt-in: CLICKSEC_COLLECTOR_BINARY=<path to otelcol-hyperdx 0.167.0>.
 */
const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
// The supervisor merges the remote configuration over the image's bootstrap
// file, which owns the shared processors and extensions; validate that merge.
const BOOTSTRAP_CONFIG = resolve(
  __dirname,
  '../../../../../docker/otel-collector/config.yaml',
);
const liveDescribe = binary ? describe : describe.skip;

const TEAM = {
  id: '507f1f77bcf86cd799439011',
  apiKey: 'COMPILED_CONFIG_LIVE_TEAM_KEY',
  collectorAuthenticationEnforced: true,
};
const DESTINATION_ID = '5e0e5e0e-0000-4000-8000-000000000001';

const flags = (targetRole: 'edge' | 'gateway') => ({
  isAllInOneImage: false,
  isLocalAppMode: false,
  isDev: false,
  ingestionApiKey: '',
  isPromqlEnabled: false,
  enableDatadogReceiver: false,
  targetRole,
});

const managedGateway = (signals: string[]) => ({
  destinationId: DESTINATION_ID,
  name: 'gateway',
  kind: 'otlp-http',
  endpoint: 'managed-gateway',
  enabled: true,
  signals,
});

const teamClickHouse = (signals: string[]) => ({
  destinationId: DESTINATION_ID,
  name: 'store',
  kind: 'clickhouse',
  enabled: true,
  signals,
});

const SOURCES = [
  { name: 'otlp-in', kind: 'otlp' },
  {
    name: 'syslog-in',
    kind: 'syslog',
    protocol: 'udp',
    format: 'rfc3164',
    listenPort: 5515,
  },
  { name: 'file-in', kind: 'filelog', include: ['/var/log/app/*.log'] },
  { name: 'journal-in', kind: 'journald', units: ['ssh.service'] },
  { name: 'hook-in', kind: 'webhook', listenPort: 8088, path: '/events' },
  { name: 'host-in', kind: 'hostmetrics', scrapers: ['cpu', 'memory'] },
  { name: 'kafka-in', kind: 'kafka', brokers: ['kafka:9092'], topic: 'logs' },
] as const;

const signalsOf = (kind: string) =>
  kind === 'otlp'
    ? ['logs', 'metrics', 'traces']
    : kind === 'hostmetrics'
      ? ['metrics']
      : ['logs'];

const definitionFor = (
  source: (typeof SOURCES)[number],
  role: 'edge' | 'gateway',
) => {
  const signals = signalsOf(source.kind);
  const destination =
    role === 'edge' ? managedGateway(signals) : teamClickHouse(signals);
  return parsePipelineDefinition(
    {
      schemaVersion: 1,
      version: 1,
      name: `live ${source.kind} ${role}`,
      enabled: true,
      target: { role },
      sources: [source],
      processors: [{ preset: 'batch-memory' }],
      routes: [{ from: source.name, to: destination.name }],
      destinations: [destination],
    },
    'livecfg',
  );
};

// The image's entrypoint sets both of these before a gateway starts.
const GATEWAY_IDENTITY = {
  CLICKSEC_GATEWAY_ID: 'compiled-config-gateway',
  CLICKSEC_GATEWAY_INCARNATION: 'compiled-config-gateway-instance',
};

const validate = (config: unknown, identity: Record<string, string> = {}) => {
  // JSON is YAML, so the compiled config goes inline through the Collector's
  // own yaml: provider, merged over the bootstrap file as the supervisor does.
  const result = spawnSync(
    binary!,
    [
      'validate',
      `--config=file:${BOOTSTRAP_CONFIG}`,
      `--config=yaml:${JSON.stringify(config)}`,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        CLICKHOUSE_ENDPOINT: 'tcp://ch-server:9000?dial_timeout=10s',
        HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE: 'default',
        ...identity,
      },
      timeout: 60_000,
    },
  );
  return {
    status: result.status,
    errors: `${result.stdout}${result.stderr}`
      .split('\n')
      .filter(line => line !== '' && !line.includes('unset environment')),
  };
};

liveDescribe('compiled configuration loads on the pinned Collector', () => {
  jest.setTimeout(120_000);

  it('the binary under test is the pinned version', () => {
    const version = spawnSync(binary!, ['--version'], { encoding: 'utf8' });
    expect(version.stdout.trim()).toBe('otelcol-hyperdx version 0.167.0');
  });

  it.each(
    SOURCES.flatMap(source =>
      (['edge', 'gateway'] as const).map(role => [source.kind, role] as const),
    ),
  )('a %s source on the %s role', (kind, role) => {
    const source = SOURCES.find(candidate => candidate.kind === kind)!;
    const compiled = compileCollectorConfig({
      team: TEAM,
      flags: flags(role),
      pipelines: [{ id: 'livecfg', definition: definitionFor(source, role) }],
      mode: 'delivery',
    });
    expect(
      validate(compiled.config, role === 'gateway' ? GATEWAY_IDENTITY : {}),
    ).toEqual({ status: 0, errors: [] });
  });

  it('refuses a gateway log pipeline when the gateway has no identity', () => {
    const compiled = compileCollectorConfig({
      team: TEAM,
      flags: flags('gateway'),
      pipelines: [
        { id: 'livecfg', definition: definitionFor(SOURCES[0], 'gateway') },
      ],
      mode: 'delivery',
    });
    const result = validate(compiled.config);
    expect(result.status).not.toBe(0);
    expect(result.errors.join('\n')).toContain(
      'lifecycle connector requires storage and exact owner',
    );
  });
});
