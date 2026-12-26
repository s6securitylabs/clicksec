import { compileCollectorConfig } from '@/pipelines/compiler';
import { isTransformProcessorConfig } from '@/pipelines/presets/normalization';
import { assertRunnerGraph } from '@/pipelines/previewGraph';
import { parsePipelineDefinition } from '@/pipelines/schema';

it.each(['parse/json-v1', 'parse/auth-json-v1', 'parse/network-json-v1'])(
  'admits and previews the fixed %s preset with no custom expression',
  preset => {
    const definition = parsePipelineDefinition({
      schemaVersion: 1,
      version: 1,
      name: 'JSON',
      enabled: false,
      target: { role: 'edge' },
      sources: [{ kind: 'otlp', name: 'in' }],
      routes: [{ from: 'in', to: 'out' }],
      processors: [{ preset }],
      destinations: [{ name: 'out', kind: 'gateway-forward' }],
    });
    const compiled = compileCollectorConfig({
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
      pipelines: [{ id: 'parse-test', definition }],
      mode: 'preview',
    });
    expect(() => assertRunnerGraph(compiled.config)).not.toThrow();
    const config = Object.values(compiled.config.processors ?? {})[0];
    if (!isTransformProcessorConfig(config))
      throw new Error('Expected fixed transform');
    expect(config.log_statements[0].statements.join('\n')).toContain(
      'ParseJSON(log.body)',
    );
    expect(config.log_statements[0].statements.join('\n')).not.toContain(
      'set(log.body',
    );
  },
);
