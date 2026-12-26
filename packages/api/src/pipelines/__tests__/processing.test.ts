import type { PipelineProcessor } from '@hyperdx/common-utils/dist/clicksec/pipelineProcessors';

import { stableSerialize } from '@/pipelines/compilerConfig';
import {
  admitRenderedProcessor,
  isLogOnlyProcessorId,
  processorComponentId,
  renderParameterisedProcessor,
  samplingHashSeed,
} from '@/pipelines/presets/processing';

const filterDrop: PipelineProcessor = {
  preset: 'filter/drop',
  scope: 'record',
  attribute: 'appname',
  values: ['healthcheck', 'kube-probe/1.29'],
};
const sample: PipelineProcessor = {
  preset: 'sample/probabilistic',
  percentage: 12.5,
  keyAttribute: 'log.record.uid',
};
const redact: PipelineProcessor = {
  preset: 'redact/sensitive',
  attributeKeys: ['password', 'http.request.header.authorization'],
  valueClasses: ['email'],
};
const enrich: PipelineProcessor = {
  preset: 'enrich/static',
  attributes: [
    { key: 'deployment.environment', value: 'production' },
    { key: 'site', value: 'lon-1' },
  ],
};

describe('parameterised processor rendering', () => {
  it('assigns deterministic component ids from pipeline and list position', () => {
    expect(processorComponentId('p1', 0, filterDrop)).toBe('filter/pipe-p1-p0');
    expect(processorComponentId('p1', 3, sample)).toBe(
      'probabilistic_sampler/pipe-p1-p3',
    );
    expect(processorComponentId('p1', 1, redact)).toBe('redaction/pipe-p1-p1');
    expect(processorComponentId('p1', 2, enrich)).toBe('attributes/pipe-p1-p2');
  });

  it('renders filter/drop as OTTL conditions from a structured match only', () => {
    expect(renderParameterisedProcessor('p1', filterDrop)).toEqual({
      error_mode: 'ignore',
      log_conditions: [
        'log.attributes["appname"] == "healthcheck"',
        'log.attributes["appname"] == "kube-probe/1.29"',
      ],
    });
    expect(
      renderParameterisedProcessor('p1', {
        ...filterDrop,
        scope: 'resource',
        attribute: 'service.name',
        values: ['noise'],
      }),
    ).toEqual({
      error_mode: 'ignore',
      log_conditions: ['resource.attributes["service.name"] == "noise"'],
    });
  });

  it('renders a record-keyed hash sampler that fails open and is seeded per pipeline', () => {
    expect(renderParameterisedProcessor('p1', sample)).toEqual({
      mode: 'hash_seed',
      hash_seed: samplingHashSeed('p1'),
      sampling_percentage: 12.5,
      attribute_source: 'record',
      from_attribute: 'log.record.uid',
      fail_closed: false,
    });
    expect(samplingHashSeed('p1')).not.toBe(samplingHashSeed('p2'));
    expect(Number.isInteger(samplingHashSeed('p1'))).toBe(true);
    expect(samplingHashSeed('p1')).toBeGreaterThanOrEqual(0);
    expect(samplingHashSeed('p1')).toBeLessThan(2 ** 32);
  });

  it('renders redaction that keeps every key, masks only what was chosen and never touches identity', () => {
    const config = renderParameterisedProcessor('p1', redact);
    expect(config).toEqual({
      allow_all_keys: true,
      blocked_key_patterns: [
        '^password\\z',
        '^http\\.request\\.header\\.authorization\\z',
      ],
      blocked_values: ['[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}'],
      ignored_keys: ['clicksec.event_id', 'clicksec.event_id_version'],
      summary: 'info',
    });
    // No `$`: nothing can be read as Collector config interpolation.
    expect(stableSerialize(config)).not.toContain('$');
  });

  it('renders enrichment as insert-only constant attributes', () => {
    expect(renderParameterisedProcessor('p1', enrich)).toEqual({
      actions: [
        {
          action: 'insert',
          key: 'deployment.environment',
          value: 'production',
        },
        { action: 'insert', key: 'site', value: 'lon-1' },
      ],
    });
  });

  it('marks only filter and sampler as log-only', () => {
    expect(isLogOnlyProcessorId('filter/pipe-p1-p0')).toBe(true);
    expect(isLogOnlyProcessorId('probabilistic_sampler/pipe-p1-p3')).toBe(true);
    expect(isLogOnlyProcessorId('redaction/pipe-p1-p1')).toBe(false);
    expect(isLogOnlyProcessorId('attributes/pipe-p1-p2')).toBe(false);
    expect(isLogOnlyProcessorId('batch')).toBe(false);
  });
});

describe('preview runner admission of parameterised processors', () => {
  const cases = [
    [0, filterDrop],
    [1, redact],
    [2, enrich],
    [3, sample],
  ] as const;

  it.each(cases)(
    'admits exactly what the compiler rendered (position %i)',
    (index, processor) => {
      const id = processorComponentId('p1', index, processor);
      expect(
        admitRenderedProcessor(
          id,
          renderParameterisedProcessor('p1', processor),
        ),
      ).toBe(true);
    },
  );

  const tampered: Array<[string, string, unknown]> = [
    [
      'an OTTL condition widened to match everything',
      'filter/pipe-p1-p0',
      {
        error_mode: 'ignore',
        log_conditions: ['log.attributes["appname"] == "x" or true'],
      },
    ],
    [
      'an arbitrary OTTL function',
      'filter/pipe-p1-p0',
      { error_mode: 'ignore', log_conditions: ['IsMatch(log.body, ".*")'] },
    ],
    [
      'a mixed-scope condition set',
      'filter/pipe-p1-p0',
      {
        error_mode: 'ignore',
        log_conditions: [
          'log.attributes["a"] == "x"',
          'resource.attributes["a"] == "x"',
        ],
      },
    ],
    [
      'an extra filter key',
      'filter/pipe-p1-p0',
      {
        error_mode: 'ignore',
        log_conditions: ['log.attributes["a"] == "x"'],
        trace_conditions: ['true'],
      },
    ],
    [
      'a sampler seed not derived from the pipeline',
      'probabilistic_sampler/pipe-p1-p3',
      {
        ...(renderParameterisedProcessor('p1', sample) as object),
        hash_seed: 1,
      },
    ],
    [
      'a user-supplied redaction pattern',
      'redaction/pipe-p1-p1',
      {
        allow_all_keys: true,
        blocked_key_patterns: [],
        blocked_values: ['.*'],
        ignored_keys: ['clicksec.event_id', 'clicksec.event_id_version'],
        summary: 'info',
      },
    ],
    [
      'redaction that deletes every unlisted key',
      'redaction/pipe-p1-p1',
      {
        ...(renderParameterisedProcessor('p1', redact) as object),
        allow_all_keys: false,
      },
    ],
    [
      'an enrichment that overwrites',
      'attributes/pipe-p1-p2',
      { actions: [{ action: 'upsert', key: 'site', value: 'x' }] },
    ],
    [
      'an enrichment forging identity',
      'attributes/pipe-p1-p2',
      { actions: [{ action: 'insert', key: 'clicksec.event_id', value: 'x' }] },
    ],
    [
      'config interpolation',
      'attributes/pipe-p1-p2',
      { actions: [{ action: 'insert', key: 'site', value: '${env:X}' }] },
    ],
    [
      'an unknown component type',
      'transform/pipe-p1-p0',
      { log_statements: [] },
    ],
    [
      'a malformed id',
      'filter/pipe-P1-p0',
      renderParameterisedProcessor('p1', filterDrop),
    ],
  ];

  it.each(tampered)('refuses %s', (_label, id, config) => {
    expect(admitRenderedProcessor(id, config)).toBe(false);
  });
});
