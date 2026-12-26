import { buildBaseline, type CollectorConfig } from '@/pipelines/baseline';
import {
  compileCollectorConfig,
  type CompilerFlags,
  type PipelineCompilerInput,
} from '@/pipelines/compiler';
import {
  parsePipelineDefinition,
  type PipelineDefinition,
  PipelineSchema,
  type PipelineSignal,
} from '@/pipelines/schema';

const team = {
  id: '507f1f77bcf86cd799439011',
  apiKey: 'test-team-key',
  collectorAuthenticationEnforced: true,
};
const flags: CompilerFlags = {
  isAllInOneImage: false,
  isLocalAppMode: false,
  isDev: false,
  ingestionApiKey: '',
  isPromqlEnabled: true,
  enableDatadogReceiver: true,
  targetRole: 'gateway',
};
const modes = ['delivery', 'display'] as const;
const signals: PipelineSignal[] = ['logs', 'metrics', 'traces'];

const definition = (
  destinationSignals: PipelineSignal[] = ['logs'],
  overrides: Partial<PipelineDefinition> = {},
): PipelineDefinition =>
  parsePipelineDefinition({
    schemaVersion: 1,
    version: 1,
    name: 'Managed ingress',
    enabled: true,
    target: { role: 'gateway' },
    sources: [{ name: 'otlp-in', kind: 'otlp' }],
    processors: [
      { preset: 'batch-memory' },
      { preset: 'redact/sensitive', attributeKeys: ['secret.token'] },
      {
        preset: 'filter/drop',
        scope: 'record',
        attribute: 'security.drop',
        values: ['yes'],
      },
    ],
    routes: [{ from: 'otlp-in', to: 'out' }],
    destinations: [
      {
        destinationId: '60000000-0000-4000-8000-000000000001',
        name: 'out',
        kind: 'file',
        enabled: true,
        signals: destinationSignals,
        format: 'json',
      },
    ],
    ...overrides,
  });

const input = (value = definition(), id = 'owned'): PipelineCompilerInput => ({
  id,
  definition: value,
});

const compile = (
  pipelines: PipelineCompilerInput[] = [input()],
  mode: 'delivery' | 'display' = 'delivery',
  flagOverrides: Partial<CompilerFlags> = {},
) =>
  compileCollectorConfig({
    team,
    flags: { ...flags, ...flagOverrides },
    pipelines,
    mode,
  });

const otlpUsers = (config: CollectorConfig, signal: PipelineSignal) =>
  Object.entries(config.service.pipelines)
    .filter(
      ([id, pipeline]) =>
        id.split('/')[0] === signal &&
        pipeline.receivers.includes('otlp/hyperdx'),
    )
    .map(([id]) => id);

const syslog = (name: string, listenPort: number) => ({
  name,
  kind: 'syslog' as const,
  protocol: 'tcp' as const,
  format: 'rfc5424' as const,
  listenPort,
});

// These assertions verify compiler wiring, not Collector processor execution
// or the absence of sensitive records at a real sink.
describe('managed OTLP ingress ownership', () => {
  it.each(modes)(
    'keeps logs on the sole processed managed path in %s',
    mode => {
      const compiled = compile([input()], mode);
      const baseline = buildBaseline({ team, flags });
      expect(otlpUsers(compiled.config, 'logs')).toEqual(['logs/pipe-owned']);
      expect(
        compiled.config.service.pipelines['logs/pipe-owned'],
      ).toMatchObject({
        receivers: ['otlp/hyperdx'],
        processors: expect.arrayContaining([
          'redaction/pipe-owned-p1',
          'filter/pipe-owned-p2',
        ]),
        exporters: [compiled.meta.destinations[0].runtimeId],
      });
      expect(compiled.config.service.pipelines['logs/in']).toEqual({
        receivers: ['fluentforward', 'datadog'],
        exporters: ['routing/logs'],
      });
      const compiledPipelines = new Map(
        Object.entries(compiled.config.service.pipelines),
      );
      for (const [id, pipeline] of Object.entries(baseline.service.pipelines)) {
        if (id === 'logs/in') continue;
        expect(compiledPipelines.get(id)).toEqual(pipeline);
      }
      expect(compiled.config.connectors?.['routing/logs']).toEqual(
        baseline.connectors?.['routing/logs'],
      );
      expect(compiled.config.exporters?.clickhouse).toEqual(
        baseline.exporters?.clickhouse,
      );
      expect(compiled.config.exporters?.['clickhouse/rrweb']).toEqual(
        baseline.exporters?.['clickhouse/rrweb'],
      );
    },
  );

  it.each(modes)(
    'preserves lifecycle processing without a baseline bypass in %s',
    mode => {
      const value = definition(['logs'], {
        destinations: [
          {
            destinationId: '60000000-0000-4000-8000-000000000001',
            name: 'out',
            kind: 'clickhouse',
            enabled: true,
            signals: ['logs'],
          },
        ],
      });
      const compiled = compile([input(value)], mode);
      expect(otlpUsers(compiled.config, 'logs')).toEqual(['logs/pipe-owned']);
      const ingress = compiled.config.service.pipelines['logs/pipe-owned'];
      if (mode === 'delivery') {
        expect(ingress).toEqual({
          receivers: ['otlp/hyperdx'],
          processors: ['memory_limiter'],
          exporters: ['clicksec_lifecycle/pipe-owned'],
        });
        expect(
          compiled.config.service.pipelines[
            'logs/pipe-owned-delivery-60000000-0000-4000-8000-000000000001'
          ],
        ).toEqual({
          receivers: ['clicksec_lifecycle/pipe-owned'],
          processors: ['redaction/pipe-owned-p1', 'filter/pipe-owned-p2'],
          exporters: [compiled.meta.destinations[0].runtimeId],
        });
      } else {
        expect(ingress.processors).toEqual(
          expect.arrayContaining([
            'redaction/pipe-owned-p1',
            'filter/pipe-owned-p2',
          ]),
        );
        expect(ingress.exporters).toEqual([
          compiled.meta.destinations[0].runtimeId,
        ]);
      }
    },
  );

  it.each(modes)(
    'owns only selected signals and disables the PromQL bypass in %s',
    mode => {
      const baseline = buildBaseline({ team, flags });
      for (const signal of signals) {
        const compiled = compile([input(definition([signal]))], mode);
        expect(otlpUsers(compiled.config, signal)).toEqual([
          `${signal}/pipe-owned`,
        ]);
        for (const other of signals.filter(candidate => candidate !== signal)) {
          expect(otlpUsers(compiled.config, other)).toEqual(
            otlpUsers(baseline, other),
          );
        }
        if (signal === 'metrics') {
          expect(compiled.config.service.pipelines.metrics.receivers).toEqual([
            'prometheus',
            'datadog',
          ]);
          expect(compiled.config.service.pipelines['metrics/promql']).toEqual({
            ...baseline.service.pipelines['metrics/promql'],
            receivers: ['nop'],
          });
          expect(
            compiled.config.service.pipelines['metrics/pipe-owned'].processors,
          ).toContain('redaction/pipe-owned-p1');
          expect(
            compiled.config.service.pipelines['metrics/pipe-owned'].processors,
          ).not.toContain('filter/pipe-owned-p2');
        }
        if (signal === 'traces') {
          expect(compiled.config.service.pipelines.traces.receivers).toEqual([
            'nop',
            'datadog',
          ]);
        }
        for (const pipeline of Object.values(
          compiled.config.service.pipelines,
        )) {
          expect(pipeline.receivers.length).toBeGreaterThan(0);
          expect(pipeline.exporters.length).toBeGreaterThan(0);
        }
      }
    },
  );

  it('preserves baseline wiring without active selected OTLP routes', () => {
    const base = definition();
    const inactiveDestination = {
      ...base,
      destinations: [
        { ...base.destinations[0], enabled: false },
        {
          ...base.destinations[0],
          name: 'unused',
          destinationId: '60000000-0000-4000-8000-000000000002',
        },
      ],
    };
    const nonOtlp = definition(['logs'], {
      sources: [syslog('syslog-in', 5514)],
      routes: [{ from: 'syslog-in', to: 'out' }],
    });
    const cases: PipelineCompilerInput[][] = [
      [],
      [input({ ...base, enabled: false })],
      [input({ ...base, target: { role: 'edge' } })],
      [input(inactiveDestination)],
      [input(nonOtlp)],
      [input({ ...nonOtlp, sources: [...nonOtlp.sources, ...base.sources] })],
    ];
    const baseline = buildBaseline({ team, flags });
    for (const mode of modes) {
      for (const pipelines of cases) {
        const compiled = compile(pipelines, mode);
        const compiledPipelines = new Map(
          Object.entries(compiled.config.service.pipelines),
        );
        for (const [id, pipeline] of Object.entries(
          baseline.service.pipelines,
        )) {
          expect(compiledPipelines.get(id)).toEqual(pipeline);
        }
      }
    }
  });

  it.each(modes)(
    'fails closed for overlapping managed definitions in %s',
    mode => {
      for (const signal of signals) {
        const first = input(definition([signal]), 'first');
        const second = input(definition([signal]), 'second');
        expect(() => compile([first, second], mode)).toThrow(
          `Managed OTLP ${signal} ingress has multiple owners: first, second`,
        );
        expect(() => compile([second, first], mode)).toThrow(
          `Managed OTLP ${signal} ingress has multiple owners: first, second`,
        );
      }
    },
  );

  it('allows disjoint definition ownership and uniform aliases within one owner', () => {
    const logs = definition();
    logs.sources.push({ name: 'alias', kind: 'otlp' });
    logs.routes.push(
      { from: 'alias', to: 'out' },
      { from: 'otlp-in', to: 'out' },
    );
    const compiled = compile([
      input(logs, 'logs-owner'),
      input(definition(['metrics']), 'metrics-owner'),
      input(definition(['traces']), 'traces-owner'),
    ]);
    for (const signal of signals) {
      expect(otlpUsers(compiled.config, signal)).toEqual([
        `${signal}/pipe-${signal}-owner`,
      ]);
    }
    expect(
      compiled.config.service.pipelines['metrics/promql'].receivers,
    ).toEqual(['nop']);
  });

  it('does not count disabled or wrong-role definitions as competing owners', () => {
    const value = definition();
    const compiled = compile([
      input(value),
      input({ ...value, enabled: false }, 'disabled'),
      input({ ...value, target: { role: 'edge' } }, 'edge'),
    ]);
    expect(otlpUsers(compiled.config, 'logs')).toEqual(['logs/pipe-owned']);
  });

  it('keeps standalone authentication and preview processor configuration', () => {
    const delivery = compile([input()], 'delivery', { standaloneAuth: 'oidc' });
    expect(
      delivery.config.receivers['otlp/hyperdx']?.protocols.grpc.auth,
    ).toEqual({ authenticator: 'oidc/hyperdx' });
    expect(otlpUsers(delivery.config, 'logs')).toEqual(['logs/pipe-owned']);
    const preview = compileCollectorConfig({
      team,
      flags,
      pipelines: [input()],
      mode: 'preview',
    });
    const previewProcessors = new Map(
      Object.entries(preview.config.processors ?? {}),
    );
    const deliveryProcessors = new Map(
      Object.entries(delivery.config.processors ?? {}),
    );
    for (const id of ['redaction/pipe-owned-p1', 'filter/pipe-owned-p2']) {
      expect(previewProcessors.get(id)).toEqual(deliveryProcessors.get(id));
      expect(previewProcessors.get(id)).toBeDefined();
    }
    expect(preview.meta.destinations).toEqual([]);
    expect(preview.requiredComponents.connectors).not.toContain(
      'clicksec_lifecycle',
    );
  });
});

describe('shared route isolation admission', () => {
  const splitRoutes = (): PipelineDefinition => {
    const value = definition();
    return {
      ...value,
      sources: [syslog('left', 5514), syslog('right', 5515)],
      destinations: [
        ...value.destinations,
        {
          destinationId: '60000000-0000-4000-8000-000000000002',
          name: 'gateway',
          kind: 'otlp-http',
          endpoint: 'managed-gateway',
          enabled: true,
          signals: ['logs'],
        },
      ],
      routes: [
        { from: 'left', to: 'gateway' },
        { from: 'right', to: 'out' },
      ],
    };
  };

  it('isolates nonuniform source routes without cross-delivery', () => {
    const value = splitRoutes();
    expect(PipelineSchema.safeParse(value).success).toBe(true);
    for (const mode of modes) {
      const compiled = compile([input(value)], mode);
      expect(
        compiled.config.service.pipelines['logs/pipe-owned-source-left'],
      ).toMatchObject({
        receivers: ['syslog/pipe-owned-left'],
        exporters: [
          compiled.meta.destinations.find(item => item.name === 'gateway')!
            .runtimeId,
        ],
      });
      expect(
        compiled.config.service.pipelines['logs/pipe-owned-source-right'],
      ).toMatchObject({
        receivers: ['syslog/pipe-owned-right'],
        exporters: [
          compiled.meta.destinations.find(item => item.name === 'out')!
            .runtimeId,
        ],
      });
    }
  });

  it('keeps uniform fan-out compatible, including duplicate routes', () => {
    const value = splitRoutes();
    value.routes.push(
      { from: 'left', to: 'out' },
      { from: 'right', to: 'gateway' },
      { from: 'left', to: 'gateway' },
    );
    expect(PipelineSchema.safeParse(value).success).toBe(true);
    const compiled = compile([input(value)]);
    expect(
      Object.values(compiled.config.service.pipelines)
        .filter(pipeline =>
          pipeline.receivers.some(id => id.startsWith('syslog/pipe-owned')),
        )
        .flatMap(pipeline => pipeline.receivers),
    ).toEqual(['syslog/pipe-owned-left', 'syslog/pipe-owned-right']);
    expect(
      compiled.config.service.pipelines['logs/pipe-owned-source-left']
        .exporters,
    ).toHaveLength(2);
  });

  it('rejects OTLP aliases with different destinations, even across signals', () => {
    for (const destinationSignals of [
      ['logs'],
      ['metrics'],
    ] as PipelineSignal[][]) {
      const value = splitRoutes();
      value.sources = [
        { name: 'left', kind: 'otlp' },
        { name: 'right', kind: 'otlp' },
      ];
      value.destinations[0].signals = destinationSignals;
      expect(PipelineSchema.safeParse(value).success).toBe(false);
      expect(() => compile([input(value)])).toThrow();
    }
  });

  it('allows separate effective routes for independent log and metric sources', () => {
    const value = splitRoutes();
    value.sources[1] = {
      name: 'right',
      kind: 'hostmetrics',
      scrapers: ['cpu'],
    };
    value.destinations[0].signals = ['metrics'];
    expect(PipelineSchema.safeParse(value).success).toBe(true);
    const compiled = compile([input(value)]);
    expect(
      compiled.config.service.pipelines['logs/pipe-owned'].receivers,
    ).toEqual(['syslog/pipe-owned']);
    expect(
      compiled.config.service.pipelines['metrics/pipe-owned'].receivers,
    ).toEqual(['host_metrics/pipe-owned']);
    expect(
      compiled.config.service.pipelines['logs/pipe-owned'].exporters,
    ).toHaveLength(1);
    expect(
      compiled.config.service.pipelines['metrics/pipe-owned'].exporters,
    ).toHaveLength(1);
  });
});
