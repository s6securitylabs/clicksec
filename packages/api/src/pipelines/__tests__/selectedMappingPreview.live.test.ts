import { request } from 'node:http';

import { SELECTED_SECURITY_MAPPINGS } from '@hyperdx/common-utils/dist/clicksec/securityMappings';

import { compileCollectorConfig } from '@/pipelines/compiler';
import { PREVIEW_LIMITS } from '@/pipelines/preview';
import { startCaptureServer } from '@/pipelines/previewCapture';
import { runPreviewJob } from '@/pipelines/previewRuntime';
import { parsePipelineDefinition } from '@/pipelines/schema';

import fixtures from './fixtures/selectedMappings.json';

const live =
  process.env.CLICKSEC_PREVIEW_RUNTIME_LIVE === '1' ? describe : describe.skip;

live('selected mappings through admitted preview', () => {
  jest.setTimeout(PREVIEW_LIMITS.timeoutMs + 5_000);

  it.each(Object.keys(SELECTED_SECURITY_MAPPINGS))(
    '%s preserves exact source time and original bodies in actual preview output',
    async preset => {
      const cases = fixtures.cases.filter(item => item.preset === preset);
      const definition = parsePipelineDefinition({
        schemaVersion: 1,
        version: 1,
        name: 'Selected mapping preview',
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
        pipelines: [{ id: 'selected-preview', definition }],
        mode: 'preview',
      });
      const result = await runPreviewJob({
        schemaVersion: 1,
        definitionHash: compiled.meta.definitionHash,
        config: compiled.config,
        fixtures: cases.map(({ id, body, attributes }) => ({
          id,
          body,
          attributes,
        })),
      });

      expect(result.collectorVersion).toBe('v0.167.0');
      expect(result.summary).toEqual({
        received: cases.length,
        kept: cases.length,
        dropped: 0,
      });
      expect(result.results).toHaveLength(cases.length);
      expect(result.diagnostics).toEqual([]);
      for (const item of cases) {
        const output = result.results.find(row => row.id === item.id);
        expect(output?.status).toBe('kept');
        if (output?.status !== 'kept') throw new Error('Missing kept fixture');
        expect(output.after.body).toBe(item.body);
        expect(output.after.attributes).toMatchObject(item.attributes);
        expect(output.after.attributes).toMatchObject(item.expected);
        const marker = `clicksec.mapping.${preset.slice('security/'.length)}`;
        expect(output.after.attributes?.[`${marker}.status`]).toBe(
          'ocsf' in item.attributes
            ? 'preserved'
            : item.classified
              ? 'classified'
              : 'unclassified',
        );
        expect(output.after.attributes?.[`${marker}.time_unix_nano`]).toBe(
          item.sourceTimeUnixNano ?? undefined,
        );
        for (const key of item.absent)
          expect(output.after.attributes?.[key]).toBeUndefined();
        expect(output.diagnostics).toEqual([]);
      }
      process.stdout.write(
        `CLICKSEC_SELECTED_PREVIEW ${JSON.stringify({ preset, definitionHash: compiled.meta.definitionHash, result })}\n`,
      );
    },
  );

  it.each(['9223372036854775808', '-9223372036854775809', '1.5'])(
    'reports capture_invalid for malformed source int64 %s',
    async intValue => {
      const capture = await startCaptureServer();
      try {
        const payload = JSON.stringify({
          resourceLogs: [
            {
              scopeLogs: [
                {
                  logRecords: [
                    {
                      body: { stringValue: 'malformed capture' },
                      attributes: [
                        {
                          key: 'clicksec.preview.fixture_id',
                          value: { stringValue: 'invalid' },
                        },
                        { key: 'source.time', value: { intValue } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        });
        await new Promise<void>((resolve, reject) => {
          const req = request(
            {
              host: '127.0.0.1',
              port: 14319,
              path: '/v1/logs',
              method: 'POST',
              agent: false,
              headers: { 'content-type': 'application/json' },
            },
            response => {
              response.resume();
              response.once('end', resolve);
              response.once('error', reject);
            },
          );
          req.once('error', reject);
          req.end(payload);
        });
        expect(() => capture.capturedFixtures(new Set(['invalid']))).toThrow(
          expect.objectContaining({ code: 'capture_invalid' }),
        );
      } finally {
        await capture.close();
      }
    },
  );
});
