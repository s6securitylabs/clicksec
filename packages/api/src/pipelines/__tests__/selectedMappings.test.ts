import { PipelineProcessorSchema } from '@hyperdx/common-utils/dist/clicksec/pipelineProcessors';

import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePreviewRunnerJob } from '@/pipelines/preview';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { compileRoutingFixture } from '@/pipelines/testSupport/routingPipelineFixture';

const presets = [
  'security/cloudtrail-console-v1',
  'security/suricata-verdict-v1',
  'security/suricata-dns-v1',
];

describe('selected source mapping admission', () => {
  it.each(presets)(
    'admits and compiles the fixed %s mapping on both roles',
    preset => {
      expect(PipelineProcessorSchema.safeParse({ preset }).success).toBe(true);
      expect(
        PipelineProcessorSchema.safeParse({ preset, statements: ['true'] })
          .success,
      ).toBe(false);
      for (const role of ['edge', 'gateway'] as const) {
        const { config, requiredComponents } = compileRoutingFixture(
          role,
          false,
          false,
          preset,
        );
        const id = `transform/pipe-routing-live-${preset.replaceAll('/', '-')}`;
        expect(config.processors?.[id]).toBeDefined();
        expect(requiredComponents.processors).toContain('transform');
        expect(JSON.stringify(config.processors?.[id])).not.toContain(
          'set(log.body',
        );
        expect(JSON.stringify(config.processors?.[id])).not.toContain(
          'set(log.time',
        );
      }
    },
  );

  it.each(['edge', 'gateway'] as const)(
    'keeps selected mappings only in logs in an unconditional three-signal %s pipeline',
    role => {
      const definition = parsePipelineDefinition({
        schemaVersion: 1,
        version: 1,
        name: 'Selected mappings with all signals',
        enabled: true,
        target: { role },
        sources: [{ name: 'in', kind: 'otlp' }],
        processors: presets.map(preset => ({ preset })),
        routes: [{ from: 'in', to: 'out' }],
        destinations: [
          {
            destinationId: '60000000-0000-4000-8000-000000000001',
            name: 'out',
            kind: 'otlp-http',
            endpoint: 'managed-gateway',
            enabled: true,
            signals: ['logs', 'metrics', 'traces'],
          },
        ],
      });
      const { config } = compileCollectorConfig({
        team: {
          id: '507f1f77bcf86cd799439011',
          apiKey: 'selected-mapping-fixture-key',
          collectorAuthenticationEnforced: true,
        },
        flags: {
          isAllInOneImage: false,
          isLocalAppMode: false,
          isDev: false,
          ingestionApiKey: '',
          isPromqlEnabled: false,
          enableDatadogReceiver: false,
          targetRole: role,
        },
        pipelines: [{ id: 'selected-signals', definition }],
        mode: 'delivery',
      });
      const selectedIds = presets.map(
        preset =>
          `transform/pipe-selected-signals-${preset.replaceAll('/', '-')}`,
      );
      const selectedBySignal: Record<string, string[]> = {};
      for (const signal of ['logs', 'metrics', 'traces']) {
        const pipeline =
          config.service.pipelines[`${signal}/pipe-selected-signals`];
        expect(pipeline).toBeDefined();
        expect(pipeline.receivers).not.toHaveLength(0);
        expect(pipeline.exporters).not.toHaveLength(0);
        selectedBySignal[signal] = Object.entries(config.service.pipelines)
          .filter(([id]) => id.startsWith(`${signal}/pipe-selected-signals`))
          .flatMap(([, chain]) => chain.processors ?? [])
          .filter(id => selectedIds.includes(id));
      }
      expect(selectedBySignal).toEqual({
        logs: selectedIds,
        metrics: [],
        traces: [],
      });
    },
  );
});

describe('selected mapping preview boundary', () => {
  it.each(presets)(
    'admits exact %s preview bytes and refuses edits',
    preset => {
      const definition = parsePipelineDefinition({
        schemaVersion: 1,
        version: 1,
        name: 'Selected format preview',
        enabled: true,
        target: { role: 'edge' },
        sources: [{ name: 'in', kind: 'otlp' }],
        processors: [{ preset }],
        routes: [{ from: 'in', to: 'gateway' }],
        destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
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
        pipelines: [{ id: 'selected', definition }],
        mode: 'preview',
      });
      const job = {
        schemaVersion: 1,
        definitionHash: compiled.meta.definitionHash,
        config: compiled.config,
        fixtures: [{ id: 'fixture', body: 'untouched' }],
      };
      expect(() => parsePreviewRunnerJob(job)).not.toThrow();
      const id = `transform/pipe-selected-${preset.replaceAll('/', '-')}`;
      job.config.processors![id] = {
        log_statements: [
          { context: 'log', statements: ['set(log.body, "tampered")'] },
        ],
      };
      expect(() => parsePreviewRunnerJob(job)).toThrow('not allowlisted');
    },
  );
});
