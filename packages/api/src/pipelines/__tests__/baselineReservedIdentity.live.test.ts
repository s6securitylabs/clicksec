import { compileCollectorConfig } from '@/pipelines/compiler';
import { runCollector } from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
const liveDescribe = binary ? describe : describe.skip;
const TEAM = {
  id: '507f1f77bcf86cd799439011',
  apiKey: 'BASELINE_RESERVED_IDENTITY_TEST_KEY',
  collectorAuthenticationEnforced: true,
};
const reserved = [
  'clicksec.team_id',
  'clicksec.event_id',
  'clicksec.event_id_version',
  'clicksec.replay_command_id',
];
const attrs = (prefix: string) => [
  ...reserved.map(key => ({ key, value: { stringValue: `${prefix}-${key}` } })),
  { key: 'ordinary.marker', value: { stringValue: `${prefix}-kept` } },
];

liveDescribe('reference baseline ClickSec identity boundary', () => {
  it('keeps raw JSON but excludes caller identity from stored attribute levels', async () => {
    jest.useRealTimers();
    const compiled = compileCollectorConfig({
      team: TEAM,
      flags: {
        isAllInOneImage: false,
        isLocalAppMode: false,
        isDev: false,
        ingestionApiKey: '',
        isPromqlEnabled: false,
        enableDatadogReceiver: false,
        targetRole: 'gateway',
      },
      pipelines: [],
      mode: 'delivery',
    });
    const body = JSON.stringify({
      'clicksec.team_id': 'body-foreign-team',
      'clicksec.event_id': 'body-fake-id',
      'clicksec.event_id_version': 'body-fake-version',
      'clicksec.replay_command_id': 'body-fake-replay',
      source: 'body-kept',
    });
    const captures = await runCollector(
      binary!,
      compiled.config,
      TEAM.apiKey,
      undefined,
      async fixture => {
        await fixture.sendSignal('logs', {
          resourceLogs: [
            {
              resource: { attributes: attrs('resource') },
              scopeLogs: [
                {
                  scope: { attributes: attrs('scope') },
                  logRecords: [
                    { body: { stringValue: body }, attributes: attrs('log') },
                  ],
                },
              ],
            },
          ],
        });
        await fixture.waitFor(
          () =>
            fixture.captures.some(capture =>
              capture.payload.resourceLogs?.some(resource =>
                resource.scopeLogs?.some(scope =>
                  scope.logRecords?.some(
                    record => record.body?.stringValue === body,
                  ),
                ),
              ),
            ),
          'baseline captured raw JSON log',
        );
        await fixture.drain();
      },
    );
    const resources = captures
      .filter(capture => capture.path === '/baseline/v1/logs')
      .flatMap(capture => capture.payload.resourceLogs ?? []);
    expect(resources).toHaveLength(1);
    const resource = resources[0];
    const scope = resource.scopeLogs?.[0];
    const log = scope?.logRecords?.[0];
    expect(log?.body?.stringValue).toBe(body);
    for (const [level, attributes, prefix] of [
      ['resource', resource.resource?.attributes, 'resource'],
      ['scope', scope?.scope?.attributes, 'scope'],
      ['log', log?.attributes, 'log'],
    ] as const) {
      expect(attributes).toEqual(
        expect.arrayContaining([
          {
            key: 'ordinary.marker',
            value: { stringValue: `${prefix}-kept` },
          },
        ]),
      );
      for (const key of reserved)
        expect(attributes?.filter(attribute => attribute.key === key)).toEqual(
          [],
        );
      if (level === 'log')
        expect(attributes).toEqual(
          expect.arrayContaining([
            { key: 'source', value: { stringValue: 'body-kept' } },
          ]),
        );
    }
  }, 120_000);
});
