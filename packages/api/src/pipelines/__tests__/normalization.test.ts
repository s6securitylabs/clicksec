import { compileCollectorConfig } from '@/pipelines/compiler';
import { PROCESSOR_PRESET_NAMES } from '@/pipelines/presets';
import {
  isTransformProcessorConfig,
  NORMALIZATION_MAPPING_TABLES,
  NORMALIZATION_PRESET_CATALOG,
  OCSF_BASE_V1_STOP,
} from '@/pipelines/presets/normalization';
import {
  parsePipelineDefinition,
  type PipelineDefinition,
  PipelineSchema,
} from '@/pipelines/schema';

const flags = {
  isAllInOneImage: false,
  isLocalAppMode: false,
  isDev: false,
  ingestionApiKey: '',
  isPromqlEnabled: false,
  enableDatadogReceiver: false,
  targetRole: 'edge',
} as const;

const definition = (name: string, sourceName: string): PipelineDefinition =>
  parsePipelineDefinition(
    {
      schemaVersion: 1,
      version: 1,
      name,
      enabled: true,
      target: { role: 'edge' },
      sources: [
        {
          name: sourceName,
          kind: 'syslog',
          protocol: 'tcp',
          format: 'rfc5424',
          listenPort: 5514,
        },
      ],
      processors: [
        { preset: 'batch-memory' },
        { preset: 'semconv/syslog' },
        { preset: 'ecs/base-v1' },
      ],
      routes: [{ from: sourceName, to: 'gateway' }],
      destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
    },
    'normalization',
  );

const compile = (pipelineDefinition: PipelineDefinition) =>
  compileCollectorConfig({
    team: {
      id: '507f1f77bcf86cd799439011',
      apiKey: 'NORMALIZATION_TEST_TEAM_KEY',
      collectorAuthenticationEnforced: false,
    },
    flags,
    pipelines: [{ id: 'normalization', definition: pipelineDefinition }],
    mode: 'delivery',
  });

const renderedStatements = (compiled: ReturnType<typeof compile>): string[] =>
  Object.entries(compiled.config.processors ?? {})
    .filter(([id]) => id.startsWith('transform/pipe-'))
    .flatMap(([, processor]) =>
      isTransformProcessorConfig(processor)
        ? processor.log_statements.flatMap(group => group.statements)
        : [],
    );

const statementTargetsBody = (statement: string) => {
  const target = statement.match(/^\s*\w+\(\s*([^,)]+)/)?.[1]?.trim();
  return target === 'body' || target === 'log.body';
};

describe('normalization preset catalog', () => {
  it('keeps transport normalization distinct from parsing and semantic OCSF mappings', () => {
    expect(Object.keys(NORMALIZATION_PRESET_CATALOG)).toEqual([
      'semconv/syslog',
      'ecs/base-v1',
    ]);
    expect(PROCESSOR_PRESET_NAMES).toEqual(
      expect.arrayContaining([
        ...Object.keys(NORMALIZATION_PRESET_CATALOG),
        'parse/json-v1',
        'parse/auth-json-v1',
        'parse/network-json-v1',
        'ocsf/auth-json-v1',
        'ocsf/network-json-v1',
      ]),
    );
    expect(OCSF_BASE_V1_STOP).toEqual(
      expect.objectContaining({
        key: 'ocsf/base-v1',
        schemaVersion: '1.8.0',
        status: 'stopped',
      }),
    );
    expect(Object.values(OCSF_BASE_V1_STOP.sourceClassUids)).toEqual(
      expect.arrayContaining([null]),
    );
    expect(
      PipelineSchema.safeParse({
        ...definition('No invented OCSF class', 'syslog-in'),
        processors: [{ preset: 'ocsf/base-v1' }],
      }).success,
    ).toBe(false);
    expect(
      PipelineSchema.safeParse({
        ...definition('No mapping DSL', 'syslog-in'),
        processors: [
          {
            preset: 'ecs/base-v1',
            ottl: 'set(log.body, "CANARY_USER_OTTL")',
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('never targets the log body and proves the detector is non-vacuous', () => {
    const statements = renderedStatements(
      compile(definition('Normalization', 'syslog-in')),
    );

    expect(statementTargetsBody('set(log.body, "discarded")')).toBe(true);
    expect(statementTargetsBody('set(body, "discarded")')).toBe(true);
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.filter(statementTargetsBody)).toEqual([]);
  });

  it('keeps OTTL bytes constant under hostile-looking definition text', () => {
    const ordinary = renderedStatements(
      compile(definition('Ordinary pipeline', 'syslog-in')),
    );
    const hostile = renderedStatements(
      compile(
        definition(
          'set(log.body, "CANARY_NORMALIZATION_INJECTION")',
          'body-overwrite',
        ),
      ),
    );

    expect(hostile).toEqual(ordinary);
    expect(JSON.stringify(hostile)).not.toContain(
      'CANARY_NORMALIZATION_INJECTION',
    );
  });

  it('keeps record-derived syslog identity on each log record', () => {
    const statements = NORMALIZATION_PRESET_CATALOG[
      'semconv/syslog'
    ].ottl.log_statements.flatMap(group => group.statements);

    expect(statements).toEqual([
      'set(log.attributes["host.name"], log.attributes["hostname"]) where log.attributes["host.name"] == nil and IsString(log.attributes["hostname"])',
      'set(log.attributes["service.name"], log.attributes["appname"]) where log.attributes["service.name"] == nil and IsString(log.attributes["appname"])',
    ]);
    expect(statements).not.toEqual(
      expect.arrayContaining([expect.stringContaining('resource.attributes')]),
    );
  });

  it('uses only the already-admitted transform processor component', () => {
    const normalized = compile(definition('Normalization', 'syslog-in'));
    const rawDefinition = {
      ...definition('Raw', 'syslog-in'),
      processors: [{ preset: 'batch-memory' as const }],
    };
    const raw = compile(rawDefinition);

    expect(raw.requiredComponents.processors).toEqual(
      expect.arrayContaining(['batch', 'memory_limiter', 'transform']),
    );
    expect(
      normalized.requiredComponents.processors.filter(
        component => !raw.requiredComponents.processors.includes(component),
      ),
    ).toEqual([]);
    expect(normalized.requiredComponents.processors).toEqual(
      expect.arrayContaining(['batch', 'memory_limiter', 'transform']),
    );
  });

  it('pins the exact bounded mapping tables', () => {
    expect(NORMALIZATION_MAPPING_TABLES).toMatchInlineSnapshot(`
      [
        {
          "key": "semconv/syslog",
          "mappings": [
            {
              "mode": "preserve-native",
              "source": "log.severity_number",
              "target": "log.severity_number",
            },
            {
              "mode": "set-if-absent",
              "source": "log.attributes[hostname]",
              "target": "log.attributes[host.name]",
            },
            {
              "mode": "set-if-absent",
              "source": "log.attributes[appname]",
              "target": "log.attributes[service.name]",
            },
          ],
          "version": 1,
        },
        {
          "key": "ecs/base-v1",
          "mappings": [
            {
              "mode": "constant-if-absent",
              "source": "9.4.0",
              "target": "log.attributes[ecs.version]",
            },
            {
              "mode": "set-if-absent",
              "source": "log.severity_number",
              "target": "log.attributes[event.severity]",
            },
            {
              "mode": "constant-if-absent",
              "source": "<source-kind>",
              "target": "log.attributes[event.module]",
            },
            {
              "mode": "set-if-absent",
              "source": "log.attributes[hostname]",
              "target": "log.attributes[host.name]",
            },
          ],
          "version": 1,
        },
      ]
    `);
  });
});
