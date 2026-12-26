import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';
import {
  type Capture,
  runCollector,
} from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
const liveDescribe = binary ? describe : describe.skip;
const TEAM = {
  id: '507f1f77bcf86cd799439011',
  apiKey: 'LIVE_INGRESS_NONSECRET_TEST_KEY',
  collectorAuthenticationEnforced: true,
};
const FLAGS = {
  isAllInOneImage: false,
  isLocalAppMode: false,
  isDev: false,
  ingestionApiKey: '',
  isPromqlEnabled: false,
  enableDatadogReceiver: false,
  targetRole: 'gateway' as const,
};
const KEEP = 'KEEP-MARKER';
const DROP = 'DROP-MARKER';
const BARRIER = 'BARRIER-MARKER';
const SECRET = 'RAW-SECRET-MARKER';

const records = (captures: Capture[], sink: 'baseline' | 'managed') =>
  captures
    .filter(capture => capture.path === `/${sink}/v1/logs`)
    .flatMap(capture => capture.payload.resourceLogs ?? [])
    .flatMap(resource => resource.scopeLogs ?? [])
    .flatMap(scope => scope.logRecords ?? []);

const hasRecord = (
  captures: Capture[],
  sink: 'baseline' | 'managed',
  marker: string,
) =>
  records(captures, sink).some(record => record.body?.stringValue === marker);

/**
 * Opt-in execution test against otelcol-hyperdx v0.167.0.
 * Capture exporters substitute physical ClickHouse sinks only. This proves
 * processing execution and absence of baseline leakage, not ClickHouse integration.
 * No processors are mocked or simulated; the Collector merges its real bootstrap.
 */
liveDescribe('managed OTLP ingress ownership on the real Collector', () => {
  it('processes managed logs exclusively while retaining unmanaged baseline ingress', async () => {
    jest.useRealTimers();

    // Run the control first so the expected managed regression failure cannot
    // prevent proof that the original baseline routing actually exports logs.
    const unmanaged = compileCollectorConfig({
      team: TEAM,
      flags: FLAGS,
      pipelines: [],
      mode: 'delivery',
    });
    const control = await runCollector(
      binary!,
      unmanaged.config,
      TEAM.apiKey,
      undefined,
      async fixture => {
        await fixture.send('UNMANAGED-MARKER', {
          secret: 'UNMANAGED-RAW-VALUE',
          discard: 'yes',
        });
        await fixture.waitFor(
          () => hasRecord(fixture.captures, 'baseline', 'UNMANAGED-MARKER'),
          'unmodified baseline control',
        );
        await fixture.drain();
      },
    );
    const controlRecord = records(control, 'baseline').find(
      record => record.body?.stringValue === 'UNMANAGED-MARKER',
    );
    expect(controlRecord).toBeDefined();
    expect(controlRecord?.attributes).toEqual(
      expect.arrayContaining([
        { key: 'secret', value: { stringValue: 'UNMANAGED-RAW-VALUE' } },
        { key: 'discard', value: { stringValue: 'yes' } },
      ]),
    );
    expect(records(control, 'managed')).toHaveLength(0);

    const definition = parsePipelineDefinition(
      {
        schemaVersion: 1,
        version: 1,
        name: 'Live managed ingress',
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
      'live-managed',
    );
    const compiled = compileCollectorConfig({
      team: TEAM,
      flags: FLAGS,
      pipelines: [{ id: 'live-managed', definition }],
      mode: 'delivery',
    });
    const connector = 'clicksec_lifecycle/pipe-live-managed';
    expect(compiled.requiredComponents.connectors).toContain(
      'clicksec_lifecycle',
    );
    const connectorDefinition = new Map(
      Object.entries(compiled.config.connectors ?? {}),
    ).get(connector);
    expect(connectorDefinition).toMatchObject({
      storage: 'file_storage/clicksec-lifecycle-live-managed',
      pipeline_id: 'live-managed',
      revision: 1,
    });
    expect(
      compiled.config.service.pipelines['logs/pipe-live-managed'].exporters,
    ).toEqual([connector]);
    const delivery =
      compiled.config.service.pipelines[
        'logs/pipe-live-managed-delivery-5e0e5e0e-0000-4000-8000-000000000001'
      ];
    expect(delivery.receivers).toEqual([connector]);
    expect(delivery.processors?.some(id => id.startsWith('redaction/'))).toBe(
      true,
    );
    expect(delivery.processors?.some(id => id.startsWith('filter/'))).toBe(
      true,
    );
    expect(compiled.meta.destinations).toHaveLength(1);
    const exporterId = compiled.meta.destinations[0].runtimeId;
    expect(exporterId).toMatch(/^otlp_http\//);
    expect(delivery.exporters).toEqual([exporterId]);
    const exporter = new Map(
      Object.entries(compiled.config.exporters ?? {}),
    ).get(exporterId);
    expect(exporter.sending_queue).toMatchObject({
      enabled: true,
      wait_for_result: true,
    });

    const captured = await runCollector(
      binary!,
      compiled.config,
      TEAM.apiKey,
      exporterId,
      async fixture => {
        await fixture.send(KEEP, { secret: SECRET });
        await fixture.send(DROP, { discard: 'yes' });
        await fixture.send(BARRIER);
        await fixture.waitFor(
          () =>
            hasRecord(fixture.captures, 'managed', KEEP) &&
            hasRecord(fixture.captures, 'managed', BARRIER),
          'managed keep and post-drop barrier',
        );
        await fixture.drain();
      },
    );
    // Inspect after graceful shutdown as well: baseline batches and exporter
    // queues have had an opportunity to flush before any negative assertion.
    expect(hasRecord(captured, 'managed', KEEP)).toBe(true);
    expect(hasRecord(captured, 'managed', BARRIER)).toBe(true);
    const managedText = JSON.stringify(
      captured.filter(c => c.path.startsWith('/managed/')),
    );
    expect(managedText).not.toContain(SECRET);
    expect(managedText).not.toContain(DROP);
    const everySink = JSON.stringify(captured);
    expect(everySink).not.toContain(SECRET);
    expect(everySink).not.toContain(DROP);
    const baselineText = JSON.stringify(
      captured.filter(c => c.path.startsWith('/baseline/')),
    );
    for (const marker of [KEEP, DROP, BARRIER, SECRET]) {
      expect(baselineText).not.toContain(marker);
    }
  }, 120_000);
});
