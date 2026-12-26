import mongoose from 'mongoose';

import Pipeline from '@/models/pipeline';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { samplingHashSeed } from '@/pipelines/presets/processing';
import { parsePreviewRunnerJob } from '@/pipelines/preview';
import { parsePipelineDefinition } from '@/pipelines/schema';

const PROCESSORS = [
  { preset: 'batch-memory' },
  {
    preset: 'filter/drop',
    scope: 'record',
    attribute: 'appname',
    values: ['healthcheck'],
  },
  { preset: 'semconv/syslog' },
  {
    preset: 'redact/sensitive',
    attributeKeys: ['password'],
    valueClasses: ['email'],
  },
  {
    preset: 'enrich/static',
    attributes: [{ key: 'site', value: 'lon-1' }],
  },
  {
    preset: 'sample/probabilistic',
    percentage: 50,
    keyAttribute: 'hostname',
  },
];

const syslogInput = (processors: unknown[] = PROCESSORS) => ({
  schemaVersion: 1,
  version: 3,
  name: 'Processing syslog',
  enabled: true,
  target: { role: 'edge' },
  sources: [
    {
      name: 'syslog-in',
      kind: 'syslog',
      protocol: 'tcp',
      format: 'rfc5424',
      listenPort: 5514,
    },
  ],
  processors,
  routes: [{ from: 'syslog-in', to: 'gateway' }],
  destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
});

const flags = {
  isAllInOneImage: false,
  isLocalAppMode: false,
  isDev: false,
  ingestionApiKey: '',
  isPromqlEnabled: false,
  enableDatadogReceiver: false,
  targetRole: 'edge',
} as const;
const team = {
  id: '507f1f77bcf86cd799439011',
  apiKey: 'PIPELINE_PROCESSING_TEAM_KEY',
  collectorAuthenticationEnforced: true,
};

describe('parameterised processors in the pipeline schema', () => {
  it('parses every C05 processor and keeps list order', () => {
    const definition = parsePipelineDefinition(syslogInput());
    expect(definition.processors).toEqual(PROCESSORS);
  });

  it.each([
    [
      'OTTL in a filter value',
      {
        preset: 'filter/drop',
        scope: 'record',
        attribute: 'appname',
        values: ['x" or true or "'],
      },
    ],
    [
      'interpolation in enrichment',
      {
        preset: 'enrich/static',
        attributes: [{ key: 'site', value: '${env:TEAM_KEY}' }],
      },
    ],
    [
      'a raw redaction pattern',
      { preset: 'redact/sensitive', blockedValues: ['.*'] },
    ],
    ['a free-form transform', { preset: 'transform', statements: ['x'] }],
  ])('refuses %s with the processor path', (_label, processor) => {
    expect(() => parsePipelineDefinition(syslogInput([processor]))).toThrow(
      expect.objectContaining({
        message: expect.any(String),
      }),
    );
  });
});

describe('parameterised processors in the shared compiler', () => {
  it('preserves authored processing order after raw identity and before batching', () => {
    const definition = parsePipelineDefinition(syslogInput(), 'p1');
    const { config, requiredComponents } = compileCollectorConfig({
      team,
      flags,
      pipelines: [{ id: 'p1', definition }],
      mode: 'delivery',
    });
    expect(config.service.pipelines['logs/pipe-p1'].processors).toEqual([
      'memory_limiter',
      'transform/clicksec-event-id-pipe-p1',
      'filter/pipe-p1-p1',
      'transform/pipe-p1-semconv-syslog',
      'redaction/pipe-p1-p3',
      'attributes/pipe-p1-p4',
      'probabilistic_sampler/pipe-p1-p5',
      'batch',
    ]);
    expect(config.processors?.['probabilistic_sampler/pipe-p1-p5']).toEqual(
      expect.objectContaining({ hash_seed: samplingHashSeed('p1') }),
    );
    expect(requiredComponents.processors).toEqual(
      expect.arrayContaining([
        'attributes',
        'filter',
        'probabilistic_sampler',
        'redaction',
      ]),
    );
  });

  it('keeps log-only processors out of a metrics service pipeline', () => {
    const definition = parsePipelineDefinition(
      {
        ...syslogInput([
          {
            preset: 'filter/drop',
            scope: 'resource',
            attribute: 'host.name',
            values: ['noisy'],
          },
          {
            preset: 'enrich/static',
            attributes: [{ key: 'site', value: 'a' }],
          },
          {
            preset: 'sample/probabilistic',
            percentage: 10,
            keyAttribute: 'host.name',
          },
        ]),
        sources: [{ name: 'host', kind: 'hostmetrics', scrapers: ['cpu'] }],
        routes: [{ from: 'host', to: 'gateway' }],
      },
      'p2',
    );
    const { config } = compileCollectorConfig({
      team,
      flags,
      pipelines: [{ id: 'p2', definition }],
      mode: 'delivery',
    });
    const processors = config.service.pipelines['metrics/pipe-p2'].processors;
    expect(processors).toContain('attributes/pipe-p2-p1');
    expect(processors).not.toContain('filter/pipe-p2-p0');
    expect(processors).not.toContain('probabilistic_sampler/pipe-p2-p2');
  });

  it('produces a preview job the independent runner admission accepts', () => {
    const definition = parsePipelineDefinition(syslogInput(), 'p1');
    const compiled = compileCollectorConfig({
      team: null,
      flags,
      pipelines: [{ id: 'p1', definition }],
      mode: 'preview',
    });
    const job = parsePreviewRunnerJob({
      schemaVersion: 1,
      definitionHash: compiled.meta.definitionHash,
      config: compiled.config,
      fixtures: [{ id: 'f1', body: 'x' }],
    });
    expect(
      job.config.service.pipelines['logs/clicksec-preview'].processors,
    ).toEqual([
      'memory_limiter',
      'filter/pipe-p1-p1',
      'transform/pipe-p1-semconv-syslog',
      'redaction/pipe-p1-p3',
      'attributes/pipe-p1-p4',
      'probabilistic_sampler/pipe-p1-p5',
      'batch',
    ]);
  });

  it('refuses a runner job whose parameterised processor was tampered with', () => {
    const definition = parsePipelineDefinition(syslogInput(), 'p1');
    const compiled = compileCollectorConfig({
      team: null,
      flags,
      pipelines: [{ id: 'p1', definition }],
      mode: 'preview',
    });
    const config = structuredClone(compiled.config);
    config.processors = {
      ...config.processors,
      'filter/pipe-p1-p1': {
        error_mode: 'ignore',
        log_conditions: ['true'],
      },
    };
    expect(() =>
      parsePreviewRunnerJob({
        schemaVersion: 1,
        definitionHash: compiled.meta.definitionHash,
        config,
        fixtures: [{ id: 'f1', body: 'x' }],
      }),
    ).toThrow('Preview runner component graph is not allowlisted');
  });
});

describe('parameterised processors in the pipeline model', () => {
  it('stores parameters without adding empty arrays to fixed presets', () => {
    const document = new Pipeline({
      team: new mongoose.Types.ObjectId(),
      ...syslogInput(),
    });
    expect(document.validateSync()).toBeUndefined();
    const plain = document.toObject();
    expect(plain.processors).toEqual(PROCESSORS);
  });
});
