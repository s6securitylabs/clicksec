import {
  pipelineSourceSignal,
  pipelineStructureWarnings,
  SOURCE_PLATFORM_CONSTRAINTS,
  validatePipelineStructure,
} from '@/clicksec/pipelineStructure';

const source = (name: string, kind: string) => ({ name, kind });
const destination = (
  name: string,
  signals: Array<'logs' | 'metrics' | 'traces'> = ['logs'],
  overrides: Record<string, unknown> = {},
) => ({
  destinationId: `id-${name}`,
  name,
  enabled: true,
  signals,
  ...overrides,
});

const definition = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  sources: [source('syslog-in', 'syslog')],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'syslog-in', to: 'primary' }],
  destinations: [destination('primary')],
  ...overrides,
});

const codes = (input: Parameters<typeof validatePipelineStructure>[0]) =>
  validatePipelineStructure(input).map(issue => issue.code);

describe('pipelineSourceSignal', () => {
  it('maps metric-bearing source kinds to metrics and everything else to logs', () => {
    expect(pipelineSourceSignal(source('h', 'hostmetrics'))).toBe('metrics');
    expect(pipelineSourceSignal(source('k', 'kubernetes'))).toBe('metrics');
    expect(pipelineSourceSignal(source('s', 'syslog'))).toBe('logs');
    expect(pipelineSourceSignal(source('f', 'filelog'))).toBe('logs');
    expect(pipelineSourceSignal(source('o', 'otlp'))).toBe('logs');
  });
});

describe('validatePipelineStructure', () => {
  it('accepts a well-formed definition', () => {
    expect(validatePipelineStructure(definition())).toEqual([]);
  });

  it('rejects duplicate source names', () => {
    const issues = validatePipelineStructure(
      definition({
        sources: [source('dup', 'syslog'), source('dup', 'filelog')],
        routes: [{ from: 'dup', to: 'primary' }],
      }),
    );
    expect(issues.map(issue => issue.code)).toContain('duplicate-source-name');
    expect(issues[0].path).toEqual(['sources']);
    expect(issues[0].message).toBe('Source names must be unique');
    expect(issues[0].recovery).toMatch(/unique/i);
  });

  it('rejects duplicate destination names and ids independently', () => {
    expect(
      codes(
        definition({
          destinations: [
            destination('primary'),
            { ...destination('primary'), destinationId: 'id-other' },
          ],
        }),
      ),
    ).toContain('duplicate-destination-name');
    expect(
      codes(
        definition({
          destinations: [destination('primary'), destination('second')].map(
            item => ({ ...item, destinationId: 'shared' }),
          ),
          routes: [
            { from: 'syslog-in', to: 'primary' },
            { from: 'syslog-in', to: 'second' },
          ],
        }),
      ),
    ).toContain('duplicate-destination-id');
  });

  it('requires an enabled destination only when the pipeline is enabled', () => {
    const disabledDestinations = {
      destinations: [destination('primary', ['logs'], { enabled: false })],
    };
    expect(codes(definition(disabledDestinations))).toContain(
      'no-enabled-destination',
    );
    expect(
      codes(definition({ ...disabledDestinations, enabled: false })),
    ).not.toContain('no-enabled-destination');
  });

  it('anchors route issues to the offending route index and field', () => {
    const issues = validatePipelineStructure(
      definition({ routes: [{ from: 'missing', to: 'primary' }] }),
    );
    expect(issues[0].code).toBe('route-source-missing');
    expect(issues[0].path).toEqual(['routes', 0, 'from']);

    const destinationIssues = validatePipelineStructure(
      definition({ routes: [{ from: 'syslog-in', to: 'missing' }] }),
    );
    expect(destinationIssues[0].code).toBe('route-destination-missing');
    expect(destinationIssues[0].path).toEqual(['routes', 0, 'to']);
  });

  it('rejects routing a source signal a destination does not admit', () => {
    const issues = validatePipelineStructure(
      definition({
        sources: [source('host', 'hostmetrics')],
        processors: [],
        routes: [{ from: 'host', to: 'primary' }],
        destinations: [destination('primary', ['logs'])],
      }),
    );
    expect(issues[0].code).toBe('route-signal-not-admitted');
    expect(issues[0].path).toEqual(['routes', 0, 'to']);
    expect(issues[0].recovery).toMatch(/metrics/);
  });

  it('exempts otlp sources from signal admission because they carry every signal', () => {
    expect(
      validatePipelineStructure(
        definition({
          sources: [source('otlp-in', 'otlp')],
          processors: [],
          routes: [{ from: 'otlp-in', to: 'primary' }],
          destinations: [destination('primary', ['traces'])],
        }),
      ),
    ).toEqual([]);
  });

  it('constrains normalization presets to their admitted source kinds', () => {
    expect(
      codes(
        definition({
          sources: [source('file-in', 'filelog')],
          processors: [{ preset: 'semconv/syslog' }],
          routes: [{ from: 'file-in', to: 'primary' }],
        }),
      ),
    ).toContain('preset-requires-syslog-sources');

    expect(
      codes(
        definition({
          sources: [source('s', 'syslog'), source('f', 'filelog')],
          processors: [{ preset: 'ecs/base-v1' }],
          routes: [
            { from: 's', to: 'primary' },
            { from: 'f', to: 'primary' },
          ],
        }),
      ),
    ).toContain('preset-requires-one-log-source-kind');

    expect(
      codes(
        definition({
          sources: [source('h', 'hostmetrics')],
          processors: [{ preset: 'ecs/base-v1' }],
          routes: [{ from: 'h', to: 'primary' }],
          destinations: [destination('primary', ['metrics'])],
        }),
      ),
    ).toContain('preset-requires-one-log-source-kind');
  });

  it('treats a legacy destination without typed signals as admitting every signal', () => {
    expect(
      validatePipelineStructure({
        enabled: true,
        sources: [source('host', 'hostmetrics')],
        processors: [],
        routes: [{ from: 'host', to: 'gateway' }],
        destinations: [{ name: 'gateway' }],
      }),
    ).toEqual([]);
  });
});

describe('effective route destination sets', () => {
  const split = (
    leftKind = 'syslog',
    rightKind = 'syslog',
    leftSignals: Array<'logs' | 'metrics' | 'traces'> = ['logs'],
    rightSignals: Array<'logs' | 'metrics' | 'traces'> = ['logs'],
  ) =>
    definition({
      sources: [source('left', leftKind), source('right', rightKind)],
      processors: [],
      destinations: [
        destination('primary', leftSignals),
        destination('secondary', rightSignals),
      ],
      routes: [
        { from: 'left', to: 'primary' },
        { from: 'right', to: 'secondary' },
      ],
    });

  it('allows source-specific sink sets, including disabled drafts', () => {
    for (const enabled of [true, false])
      expect(validatePipelineStructure({ ...split(), enabled })).toEqual([]);
  });

  it('compares sets independently of route order and duplicates', () => {
    const input = split();
    input.routes = [
      { from: 'left', to: 'secondary' },
      { from: 'right', to: 'primary' },
      { from: 'left', to: 'primary' },
      { from: 'right', to: 'secondary' },
      { from: 'left', to: 'primary' },
    ];
    expect(validatePipelineStructure(input)).toEqual([]);
    expect(
      validatePipelineStructure({
        ...input,
        routes: [...input.routes].reverse(),
      }),
    ).toEqual([]);
  });

  it('ignores unrouted sources and routes to disabled destinations', () => {
    const input = split();
    input.sources.push(source('unrouted', 'filelog'));
    input.destinations[1].enabled = false;
    expect(validatePipelineStructure(input)).toEqual([]);

    input.routes.push({ from: 'left', to: 'secondary' });
    expect(validatePipelineStructure(input)).toEqual([]);
  });

  it('allows different destinations when independent sources emit disjoint signals', () => {
    expect(
      validatePipelineStructure(
        split('syslog', 'hostmetrics', ['logs'], ['metrics']),
      ),
    ).toEqual([]);
  });

  it('checks metric source unions as well as log source unions', () => {
    expect(
      codes(split('hostmetrics', 'kubernetes', ['metrics'], ['metrics'])),
    ).toEqual([]);
  });

  it.each(['logs', 'metrics', 'traces'] as const)(
    'rejects different OTLP alias destinations for %s',
    signal => {
      expect(codes(split('otlp', 'otlp', [signal], [signal]))).toContain(
        'nonuniform-otlp-destinations',
      );
    },
  );

  it('rejects OTLP alias isolation even when destination signals are disjoint', () => {
    expect(
      validatePipelineStructure(split('otlp', 'otlp', ['logs'], ['metrics'])),
    ).toContainEqual({
      code: 'nonuniform-otlp-destinations',
      path: ['routes'],
      message:
        'Actively routed OTLP source names must have the same enabled destinations',
      recovery:
        'Use one OTLP source name and attach the intended destinations to it, or give every active OTLP name the same enabled destination set. OTLP names share one receiver and cannot identify separate senders, even across signals.',
    });
  });

  it('allows one OTLP source to select different destinations per signal', () => {
    const input = split('otlp', 'otlp', ['logs'], ['metrics']);
    input.routes = [
      { from: 'left', to: 'primary' },
      { from: 'left', to: 'secondary' },
    ];
    expect(validatePipelineStructure(input)).toEqual([]);
  });

  it('checks OTLP and independent sources together on overlapping signals', () => {
    expect(codes(split('otlp', 'syslog'))).toEqual([]);
  });

  it('accepts uniform OTLP aliases and legacy destination defaults', () => {
    expect(
      validatePipelineStructure({
        enabled: true,
        sources: [source('left', 'otlp'), source('right', 'otlp')],
        processors: [],
        destinations: [
          { name: 'primary' },
          { name: 'disabled', enabled: false },
        ],
        routes: [
          { from: 'left', to: 'primary' },
          { from: 'right', to: 'primary' },
          { from: 'left', to: 'primary' },
          { from: 'right', to: 'disabled' },
        ],
      }),
    ).toEqual([]);
  });
});

describe('pipelineStructureWarnings', () => {
  it('reports a source that no route collects from', () => {
    const warnings = pipelineStructureWarnings(
      definition({
        sources: [source('syslog-in', 'syslog'), source('orphan', 'filelog')],
      }),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0].code).toBe('source-not-routed');
    expect(warnings[0].path).toEqual(['sources', 1]);
  });

  it('reports a log-only processor in a pipeline that collects no logs', () => {
    const warnings = pipelineStructureWarnings(
      definition({
        sources: [source('host', 'hostmetrics')],
        routes: [{ from: 'host', to: 'primary' }],
        destinations: [destination('primary', ['metrics'])],
        processors: [
          { preset: 'filter/drop' },
          { preset: 'enrich/static' },
          { preset: 'sample/probabilistic' },
        ],
      }),
    );
    expect(warnings.map(({ code, path }) => ({ code, path }))).toEqual([
      { code: 'processor-logs-only', path: ['processors', 0] },
      { code: 'processor-logs-only', path: ['processors', 2] },
    ]);
  });

  it('stays silent about log-only processors when a log source is present', () => {
    expect(
      pipelineStructureWarnings(
        definition({ processors: [{ preset: 'filter/drop' }] }),
      ),
    ).toEqual([]);
  });

  it('reports a destination that no route delivers to', () => {
    const warnings = pipelineStructureWarnings(
      definition({
        destinations: [destination('primary'), destination('unused')],
      }),
    );
    expect(warnings.map(warning => warning.code)).toEqual([
      'destination-not-routed',
    ]);
    expect(warnings[0].path).toEqual(['destinations', 1]);
  });

  it('reports a disabled destination that routes still target', () => {
    const warnings = pipelineStructureWarnings(
      definition({
        destinations: [destination('primary', ['logs'], { enabled: false })],
      }),
    );
    expect(warnings.map(warning => warning.code)).toContain(
      'destination-disabled',
    );
  });

  it('stays silent on a fully routed definition', () => {
    expect(pipelineStructureWarnings(definition())).toEqual([]);
  });
});

describe('SOURCE_PLATFORM_CONSTRAINTS', () => {
  it('names the runtime prerequisite for host-constrained source kinds', () => {
    expect(SOURCE_PLATFORM_CONSTRAINTS.journald).toMatch(/systemd/);
    expect(SOURCE_PLATFORM_CONSTRAINTS.windowseventlog).toMatch(/Windows/);
  });
});
