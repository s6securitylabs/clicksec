import { randomBytes, randomUUID } from 'node:crypto';

import {
  extracted,
  signals,
} from '@/pipelines/__tests__/managedAllSignalsLiveCapture';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { runCollector } from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
const live = binary ? describe : describe.skip;
const tenants = [
  {
    teamId: '507f1f77bcf86cd799439011',
    foreignTeam: '507f191e810c19729de860eb',
    ingestionKey: 'S61_TEAM_A_NONSECRET_TEST_KEY',
    foreignKey: 'S61_TEAM_B_NONSECRET_TEST_KEY',
  },
  {
    teamId: '507f191e810c19729de860eb',
    foreignTeam: '507f1f77bcf86cd799439011',
    ingestionKey: 'S61_TEAM_B_NONSECRET_TEST_KEY',
    foreignKey: 'S61_TEAM_A_NONSECRET_TEST_KEY',
  },
];
live('managed all-signal trusted tenant attribution', () => {
  it.each(tenants)(
    'overwrites a forged tenant for $teamId',
    async ({ teamId, foreignTeam, ingestionKey, foreignKey }) => {
      jest.useRealTimers();
      const marker = `CLICKSEC-S61-${randomUUID()}`;
      const now = BigInt(Date.now()) * 1_000_000n;
      const timestamp = now.toString();
      const untrusted = [
        { key: 'clicksec.team_id', value: { stringValue: foreignTeam } },
        {
          key: 'clicksec.event_id',
          value: { stringValue: 'S61_UNTRUSTED_ID' },
        },
        {
          key: 'clicksec.event_id_version',
          value: { stringValue: 'S61_UNTRUSTED_VERSION' },
        },
        {
          key: 'clicksec.replay_command_id',
          value: { stringValue: 'S61_UNTRUSTED_REPLAY' },
        },
      ];
      const resourceAttributes = [
        ...untrusted,
        { key: 'service.name', value: { stringValue: 'S61_KEPT_RESOURCE' } },
      ];
      const scopeAttributes = [
        ...untrusted,
        { key: 'proof.scope', value: { stringValue: 'S61_KEPT_SCOPE' } },
      ];
      const payloads = {
        logs: {
          resourceLogs: [
            {
              resource: { attributes: resourceAttributes },
              scopeLogs: [
                {
                  scope: { name: 'clicksec-s61', attributes: scopeAttributes },
                  logRecords: [
                    {
                      timeUnixNano: timestamp,
                      body: { stringValue: marker },
                      attributes: untrusted,
                    },
                  ],
                },
              ],
            },
          ],
        },
        metrics: {
          resourceMetrics: [
            {
              resource: { attributes: resourceAttributes },
              scopeMetrics: [
                {
                  scope: { name: 'clicksec-s61', attributes: scopeAttributes },
                  metrics: [
                    {
                      name: marker,
                      gauge: {
                        dataPoints: [
                          {
                            timeUnixNano: timestamp,
                            asInt: '7',
                            attributes: untrusted,
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
        traces: {
          resourceSpans: [
            {
              resource: { attributes: resourceAttributes },
              scopeSpans: [
                {
                  scope: { name: 'clicksec-s61', attributes: scopeAttributes },
                  spans: [
                    {
                      traceId: randomBytes(16).toString('hex'),
                      spanId: randomBytes(8).toString('hex'),
                      name: marker,
                      startTimeUnixNano: timestamp,
                      endTimeUnixNano: (now + 1_000_000n).toString(),
                      attributes: untrusted,
                    },
                  ],
                },
              ],
            },
          ],
        },
      };
      const payloadFor = (signal: (typeof signals)[number]) => {
        switch (signal) {
          case 'logs':
            return payloads.logs;
          case 'metrics':
            return payloads.metrics;
          case 'traces':
            return payloads.traces;
        }
      };
      const definition = parsePipelineDefinition({
        schemaVersion: 1,
        version: 1,
        name: 'Managed all-signal identity proof',
        enabled: true,
        target: { role: 'gateway' },
        sources: [{ name: 'otlp-in', kind: 'otlp' }],
        processors: [],
        routes: [{ from: 'otlp-in', to: 'remote' }],
        destinations: [
          {
            destinationId: '60000000-0000-4000-8000-000000000061',
            name: 'remote',
            kind: 'otlp-http',
            endpoint: 'managed-gateway',
            enabled: true,
            signals: [...signals],
          },
        ],
      });
      const compiled = compileCollectorConfig({
        team: {
          id: teamId,
          apiKey: ingestionKey,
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
        pipelines: [{ id: 'managed-all-signals', definition }],
        mode: 'delivery',
      });
      expect(compiled.meta.destinations).toHaveLength(1);
      // Logs and the other signals leave through separate exporters.
      const exporterIds = (compiled.meta.destinations[0].transports ?? []).map(
        transport => transport.runtimeId,
      );
      expect(exporterIds).toHaveLength(2);
      const pipelines = new Map(
        Object.entries(compiled.config.service.pipelines),
      );
      for (const signal of signals) {
        const id = `${signal}/pipe-managed-all-signals`;
        expect(pipelines.get(id)).toBeDefined();
      }
      const captures = await runCollector(
        binary!,
        compiled.config,
        ingestionKey,
        exporterIds,
        async fixture => {
          for (const signal of signals) {
            await expect(
              fixture.sendSignal(signal, payloadFor(signal), foreignKey),
            ).rejects.toThrow(/OTLP (401|403)/);
            await fixture.sendSignal(signal, payloadFor(signal));
          }
          await fixture.waitFor(
            () =>
              signals.every(signal =>
                extracted(fixture.captures, signal).some(
                  item => item.marker === marker,
                ),
              ),
            'managed all-signal capture',
          );
          await fixture.drain();
        },
      );
      for (const signal of signals) {
        const matched = extracted(captures, signal).filter(
          item => item.marker === marker,
        );
        expect(matched).toHaveLength(1);
        const tenant = matched[0].attrs.filter(
          item => item.key === 'clicksec.team_id',
        );
        expect(tenant).toEqual([
          { key: 'clicksec.team_id', value: { stringValue: teamId } },
        ]);
      }
      const capturedText = JSON.stringify(captures);
      for (const value of [
        foreignTeam,
        foreignKey,
        ingestionKey,
        'S61_UNTRUSTED_ID',
        'S61_UNTRUSTED_VERSION',
        'S61_UNTRUSTED_REPLAY',
      ])
        expect(capturedText).not.toContain(value);
      expect(capturedText).toContain('S61_KEPT_RESOURCE');
      expect(capturedText).toContain('S61_KEPT_SCOPE');
    },
    120_000,
  );
});
