import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { runCollector } from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
const liveDescribe = binary ? describe : describe.skip;

// Final-configuration release-safety regressions. Run alongside managedOtlpIngress.live.test.ts
// for the unmanaged baseline and managed-without-custom positive controls.
liveDescribe('managed OTLP custom merge safety on the real Collector', () => {
  it.each([
    'bypass',
    'redaction-exemption',
    'exporter-override',
    'auth-extension-override',
    'safe-tuning',
  ] as const)(
    'does not leak raw or dropped logs through a custom %s',
    async conflict => {
      jest.useRealTimers();
      const key = 'MERGE_NONSECRET_TEST_KEY';
      const definition = parsePipelineDefinition(
        {
          schemaVersion: 1,
          version: 1,
          name: 'Protected custom merge',
          enabled: true,
          target: { role: 'gateway' },
          sources: [{ name: 'otlp-in', kind: 'otlp' }],
          processors: [
            { preset: 'batch-memory' },
            {
              preset: 'redact/sensitive',
              attributeKeys: ['secret'],
              valueClasses: [],
            },
            {
              preset: 'filter/drop',
              scope: 'record',
              attribute: 'discard',
              values: ['yes'],
            },
          ],
          routes: [{ from: 'otlp-in', to: 'gateway' }],
          destinations: [
            {
              destinationId: '5e0e5e0e-0000-4000-8000-000000000001',
              name: 'gateway',
              kind: 'otlp-http',
              endpoint: 'managed-gateway',
              enabled: true,
              signals: ['logs'],
            },
          ],
        },
        'merge-protected',
      );
      const compiled = compileCollectorConfig({
        team: {
          id: '507f1f77bcf86cd799439011',
          apiKey: key,
          collectorAuthenticationEnforced: true,
        },
        flags: {
          isAllInOneImage: false,
          isLocalAppMode: false,
          isDev: false,
          ingestionApiKey: '',
          isPromqlEnabled: false,
          enableDatadogReceiver: false,
          targetRole: 'gateway',
        },
        pipelines: [{ id: 'merge-protected', definition }],
        mode: 'delivery',
      });
      const exporter = compiled.meta.destinations[0].runtimeId;
      // Supervisor config_files puts the custom file before the remote offer.
      // These new names/leaves survive even with the remote offer loaded last.
      const custom =
        conflict === 'safe-tuning'
          ? { processors: { batch: { timeout: '100ms' } } }
          : conflict === 'bypass'
            ? {
                service: {
                  pipelines: {
                    'logs/custom-bypass': {
                      receivers: ['otlp/hyperdx'],
                      processors: ['batch'],
                      exporters: [exporter],
                    },
                  },
                },
              }
            : conflict === 'exporter-override'
              ? {
                  exporters: {
                    [exporter]: {
                      headers: { 'x-clicksec-route': 'foreign' },
                    },
                  },
                }
              : conflict === 'auth-extension-override'
                ? {
                    extensions: {
                      'bearertokenauth/hyperdx': {
                        header: 'x-clicksec-route',
                      },
                    },
                  }
                : {
                    processors: {
                      'redaction/pipe-merge-protected-p1': {
                        ignored_key_patterns: ['^secret$'],
                      },
                    },
                  };
      const captures = await runCollector(
        binary!,
        compiled.config,
        key,
        exporter,
        async fixture => {
          await fixture.send('MERGE-KEEP', { secret: 'MERGE-RAW-SECRET' });
          await fixture.send('MERGE-DROP', { discard: 'yes' });
          await fixture.send('MERGE-BARRIER');
          await fixture.waitFor(() => {
            const text = JSON.stringify(fixture.captures);
            return (
              text.includes('MERGE-KEEP') && text.includes('MERGE-BARRIER')
            );
          }, 'keep record and post-drop barrier');
          await fixture.drain();
        },
        custom,
        conflict !== 'safe-tuning',
      );
      if (conflict !== 'safe-tuning') {
        expect(captures).toEqual([]);
        return;
      }
      // All physical sinks, after graceful Collector shutdown/queue flush.
      const text = JSON.stringify(captures);
      expect(text).toContain('MERGE-KEEP');
      expect(text).toContain('MERGE-BARRIER');
      expect(text).not.toContain('MERGE-RAW-SECRET');
      expect(text).not.toContain('MERGE-DROP');
      const baseline = JSON.stringify(
        captures.filter(capture => capture.path.startsWith('/baseline/')),
      );
      expect(baseline).not.toContain('MERGE-');
    },
    120_000,
  );
});
