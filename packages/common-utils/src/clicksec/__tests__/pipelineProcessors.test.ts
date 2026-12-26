import {
  FIXED_PROCESSOR_PRESETS,
  isParameterisedProcessorPreset,
  PARAMETERISED_PROCESSOR_PRESETS,
  PipelineProcessorSchema,
  processorIssues,
  REDACTION_VALUE_CLASSES,
} from '@/clicksec/pipelineProcessors';

const parse = (value: unknown) => PipelineProcessorSchema.safeParse(value);
const accepts = (value: unknown) => expect(parse(value).success).toBe(true);
const rejects = (value: unknown) => expect(parse(value).success).toBe(false);

describe('fixed presets', () => {
  it('preserves the existing presets and admits fixed parsing/semantic mappings', () => {
    expect(FIXED_PROCESSOR_PRESETS).toEqual([
      'batch-memory',
      'semconv/syslog',
      'ecs/base-v1',
      'parse/json-v1',
      'parse/auth-json-v1',
      'parse/network-json-v1',
      'ocsf/auth-json-v1',
      'ocsf/network-json-v1',
      'security/cloudtrail-console-v1',
      'security/suricata-verdict-v1',
      'security/suricata-dns-v1',
    ]);
    for (const preset of FIXED_PROCESSOR_PRESETS) accepts({ preset });
  });

  it('refuses parameters on a fixed preset', () => {
    rejects({ preset: 'batch-memory', percentage: 10 });
  });

  it('refuses an unknown preset', () => {
    rejects({ preset: 'transform/ottl', statements: ['set(body, "x")'] });
  });
});

describe('filter/drop', () => {
  const valid = {
    preset: 'filter/drop',
    scope: 'record',
    attribute: 'appname',
    values: ['healthcheck', 'kube-probe/1.29'],
  };

  it('accepts a structured attribute match', () => {
    accepts(valid);
    accepts({ ...valid, scope: 'resource', attribute: 'service.name' });
  });

  it.each([
    ['a quote', 'a"b'],
    ['a backslash', 'a\\b'],
    ['config interpolation', '${env:SECRET}'],
    ['a dollar sign', 'cost$'],
    ['a control character', 'a\nb'],
    ['a brace', '{x}'],
    ['an empty value', ''],
  ])('refuses a value containing %s', (_label, value) => {
    rejects({ ...valid, values: [value] });
  });

  it.each([
    ['OTTL syntax', 'attributes["x"]'],
    ['a leading digit', '1key'],
    ['a space', 'app name'],
    ['a quote', 'a"'],
  ])('refuses an attribute key containing %s', (_label, attribute) => {
    rejects({ ...valid, attribute });
  });

  it('bounds and de-duplicates values', () => {
    rejects({ ...valid, values: [] });
    rejects({ ...valid, values: ['a', 'a'] });
    rejects({
      ...valid,
      values: Array.from({ length: 17 }, (_, i) => `v${i}`),
    });
  });

  it('refuses free-form fields', () => {
    rejects({ ...valid, condition: 'true' });
  });
});

describe('sample/probabilistic', () => {
  const valid = {
    preset: 'sample/probabilistic',
    percentage: 25,
    keyAttribute: 'log.record.uid',
  };

  it('accepts a bounded percentage keyed by a record attribute', () => {
    accepts(valid);
    accepts({ ...valid, percentage: 0.01 });
    accepts({ ...valid, percentage: 99.99 });
  });

  it.each([0, 100, -1, 100.5, 12.345, Number.NaN])(
    'refuses percentage %p',
    percentage => rejects({ ...valid, percentage }),
  );

  it('requires a key attribute because logs carry no trace randomness', () => {
    rejects({ preset: 'sample/probabilistic', percentage: 25 });
  });
});

describe('redact/sensitive', () => {
  it('accepts attribute keys and named value classes only', () => {
    accepts({
      preset: 'redact/sensitive',
      attributeKeys: ['password', 'http.request.header.authorization'],
      valueClasses: ['email', 'payment-card'],
    });
    accepts({ preset: 'redact/sensitive', attributeKeys: ['token'] });
    accepts({ preset: 'redact/sensitive', valueClasses: ['bearer-token'] });
  });

  it('exposes named classes, never a user-supplied pattern', () => {
    expect(Object.keys(REDACTION_VALUE_CLASSES).sort()).toEqual([
      'aws-access-key-id',
      'bearer-token',
      'email',
      'payment-card',
    ]);
    rejects({ preset: 'redact/sensitive', valueClasses: ['.*'] });
    rejects({ preset: 'redact/sensitive', blockedValues: ['.*'] });
  });

  it('requires at least one key or class', () => {
    rejects({ preset: 'redact/sensitive' });
    rejects({
      preset: 'redact/sensitive',
      attributeKeys: [],
      valueClasses: [],
    });
  });

  it('cannot target ClickSec identity attributes', () => {
    rejects({
      preset: 'redact/sensitive',
      attributeKeys: ['clicksec.event_id'],
    });
  });
});

describe('enrich/static', () => {
  it('accepts constant attributes', () => {
    accepts({
      preset: 'enrich/static',
      attributes: [
        { key: 'deployment.environment', value: 'production' },
        { key: 'site', value: 'lon-1' },
      ],
    });
  });

  it('cannot forge ClickSec identity or tenancy attributes', () => {
    rejects({
      preset: 'enrich/static',
      attributes: [{ key: 'clicksec.event_id', value: 'forged' }],
    });
    rejects({
      preset: 'enrich/static',
      attributes: [{ key: 'ClickSec.team', value: 'other' }],
    });
  });

  it('refuses duplicate keys and unsafe values', () => {
    rejects({
      preset: 'enrich/static',
      attributes: [
        { key: 'site', value: 'a' },
        { key: 'site', value: 'b' },
      ],
    });
    rejects({
      preset: 'enrich/static',
      attributes: [{ key: 'site', value: '${env:X}' }],
    });
  });
});

describe('helpers', () => {
  it('classifies parameterised presets', () => {
    expect(PARAMETERISED_PROCESSOR_PRESETS).toEqual([
      'filter/drop',
      'sample/probabilistic',
      'redact/sensitive',
      'enrich/static',
    ]);
    expect(isParameterisedProcessorPreset('filter/drop')).toBe(true);
    expect(isParameterisedProcessorPreset('batch-memory')).toBe(false);
  });

  it('reports the offending field path for inline UI diagnostics', () => {
    expect(
      processorIssues({
        preset: 'filter/drop',
        scope: 'record',
        attribute: 'appname',
        values: ['ok', 'bad"'],
      }),
    ).toEqual([
      { path: 'values.1', message: expect.stringMatching(/letters/i) },
    ]);
    expect(processorIssues({ preset: 'batch-memory' })).toEqual([]);
  });
});
