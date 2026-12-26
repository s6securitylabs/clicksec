import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePreviewRunnerJob } from '@/pipelines/preview';
import { parsePipelineDefinition } from '@/pipelines/schema';

const compile = (processors: unknown[]) => {
  const definition = parsePipelineDefinition(
    {
      schemaVersion: 1,
      version: 1,
      name: 'Unprocessed OTLP',
      enabled: true,
      target: { role: 'edge' },
      sources: [{ name: 'input', kind: 'otlp' }],
      processors,
      routes: [{ from: 'input', to: 'gateway' }],
      destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
    },
    'empty-preview',
  );
  return compileCollectorConfig({
    team: null,
    flags: {
      isAllInOneImage: false,
      isLocalAppMode: false,
      isDev: false,
      ingestionApiKey: '',
      isPromqlEnabled: false,
      enableDatadogReceiver: false,
      targetRole: 'edge',
    },
    pipelines: [{ id: 'empty-preview', definition }],
    mode: 'preview',
  });
};
const job = (processors: unknown[]) => {
  const compiled = compile(processors);
  return {
    schemaVersion: 1,
    definitionHash: compiled.meta.definitionHash,
    config: compiled.config,
    fixtures: [{ id: 'one', body: 'Synthetic unprocessed OTLP record' }],
  };
};

describe('schema-admitted OTLP pipeline preview', () => {
  it('admits a normal processor pipeline through the real runner boundary', () => {
    expect(
      parsePreviewRunnerJob(job([{ preset: 'batch-memory' }])).fixtures,
    ).toEqual([{ id: 'one', body: 'Synthetic unprocessed OTLP record' }]);
  });
  it('admits a valid pipeline without processors through the same boundary', () => {
    expect(parsePreviewRunnerJob(job([])).fixtures).toEqual([
      { id: 'one', body: 'Synthetic unprocessed OTLP record' },
    ]);
  });
  it('still refuses a changed capture endpoint', () => {
    const input = job([{ preset: 'batch-memory' }]);
    input.config.exporters!['otlphttp/clicksec-preview'] = {
      endpoint: 'http://127.0.0.1:14320',
    };
    expect(() => parsePreviewRunnerJob(input)).toThrow('not allowlisted');
  });
});
