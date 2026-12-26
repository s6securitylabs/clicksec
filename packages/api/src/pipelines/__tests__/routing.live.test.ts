import { calculateEventId } from '@/pipelines/eventIdentity';
import {
  type RouteCapture,
  withRoutingCollector,
} from '@/pipelines/testSupport/routingCollectorFixture';
import { compileRoutingFixture as make } from '@/pipelines/testSupport/routingPipelineFixture';

const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
const live = binary ? describe : describe.skip;
const records = (captures: RouteCapture[], sink: string) =>
  captures.filter(item => item.sink === sink).flatMap(item => item.records);
const attrs = (record: ReturnType<typeof records>[number]) =>
  Object.fromEntries(
    record.attributes.map(item => [
      item.key,
      item.value.stringValue ?? item.value.intValue,
    ]),
  );
live('real pinned Collector routing', () => {
  jest.setTimeout(45000);
  it('admits SDK resource-only source identity with immutable raw fields and trusted ownership', async () => {
    await withRoutingCollector(
      binary!,
      make('gateway').config,
      async fixture => {
        fixture.available.set('b', false);
        await fixture.send(
          'sdk-resource-raw',
          {
            route: 'both',
            'clicksec.team_id': 'forged-team',
            'clicksec.replay_command_id': 'forged-command',
          },
          'resource',
        );
        await fixture.waitFor(
          () => records(fixture.captures, 'a').length === 1,
        );
        fixture.available.set('b', true);
        await fixture.waitFor(
          () => records(fixture.captures, 'b').length === 1,
        );
        const a = attrs(records(fixture.captures, 'a')[0]);
        const b = attrs(records(fixture.captures, 'b')[0]);
        expect(a['clicksec.event_id']).toBe(
          calculateEventId({
            teamId: '507f1f77bcf86cd799439011',
            pipelineId: 'routing-live',
            signal: 'logs',
            sourceProtocol: 'otlp',
            sourceIdentity: 'sdk-resource-instance',
            fields: {
              observedTimeUnixNano: 0n,
              eventTimeUnixNano: BigInt(
                records(fixture.captures, 'a')[0].timeUnixNano!,
              ),
              traceId: '00000000000000000000000000000000',
              spanId: '0000000000000000',
              severityNumber: 0,
              body: 'sdk-resource-raw',
              resource: {
                'service.instance.id': 'sdk-resource-instance',
                'service.name': 'sdk-fixture',
                'clicksec.team_id': 'forged-team',
                'clicksec.replay_command_id': 'forged-command',
              },
              scope: { name: 'routing-fixture' },
              attributes: { route: 'both' },
            },
          }),
        );
        expect(a['clicksec.event_id']).toBe(b['clicksec.event_id']);
        expect(a['clicksec.event_id_version']).toBe('clicksec.event-id.v1');
        expect(a['clicksec.team_id']).toBe('507f1f77bcf86cd799439011');
        expect(a['clicksec.pipeline_id']).toBe('routing-live');
        expect(a['clicksec.replay_command_id']).toBeUndefined();
        expect(a['service.instance.id']).toBeUndefined();
        for (const capture of fixture.captures) {
          expect(capture.records[0].body.stringValue).toBe('sdk-resource-raw');
          const resource = Object.fromEntries(
            capture.resourceAttributes[0].map(item => [
              item.key,
              item.value.stringValue,
            ]),
          );
          expect(resource['service.instance.id']).toBe('sdk-resource-instance');
          expect(resource['service.name']).toBe('sdk-fixture');
          expect(resource['clicksec.pipeline_id']).toBeUndefined();
        }
      },
    );
  });
  it('accepts logs without service.instance.id, keeps senders apart and repeats an identity only for the same record', async () => {
    const time = `${Date.now()}000000`;
    const payload = (host: string, ...bodies: string[]) => ({
      resourceLogs: [
        {
          resource: {
            attributes: [{ key: 'host.name', value: { stringValue: host } }],
          },
          scopeLogs: [
            {
              logRecords: bodies.map(body => ({
                timeUnixNano: time,
                body: { stringValue: body },
                attributes: [{ key: 'route', value: { stringValue: 'a' } }],
              })),
            },
          ],
        },
      ],
    });
    await withRoutingCollector(
      binary!,
      make('gateway').config,
      async fixture => {
        const delivered = () => records(fixture.captures, 'a');
        const sendAndWait = async (host: string, count: number) => {
          await fixture.sendPayload(payload(host, 'nameless'));
          await fixture.waitFor(() => delivered().length === count);
          return attrs(delivered()[count - 1]);
        };
        const first = await sendAndWait('host-a', 1);
        const retried = await sendAndWait('host-a', 2);
        const otherHost = await sendAndWait('host-b', 3);
        expect(first['clicksec.event_id']).toMatch(/^[a-f0-9]{64}$/);
        expect(first['clicksec.event_id_version']).toBe('clicksec.event-id.v1');
        expect(first['clicksec.team_id']).toBe('507f1f77bcf86cd799439011');
        expect(first['clicksec.pipeline_id']).toBe('routing-live');
        expect(first['service.instance.id']).toBeUndefined();
        expect(retried['clicksec.event_id']).toBe(first['clicksec.event_id']);
        expect(otherHost['clicksec.event_id']).not.toBe(
          first['clicksec.event_id'],
        );

        // One record that can never be saved: the sender is told not to retry
        // (400, not 503) and the records around it are still delivered.
        const mixed = payload('host-a', 'before', 'repeated-key', 'after');
        mixed.resourceLogs[0].scopeLogs[0].logRecords[1].attributes.push({
          key: 'route',
          value: { stringValue: 'b' },
        });
        await expect(fixture.sendPayload(mixed)).rejects.toThrow(
          'Collector ingress: 400',
        );
        await fixture.waitFor(() => delivered().length === 5);
        expect(
          delivered()
            .slice(3)
            .map(record => record.body.stringValue),
        ).toEqual(['before', 'after']);
      },
    );
  });
  it.each(['edge', 'gateway'] as const)(
    'matches provider-shaped attribute/value literally on %s',
    async role => {
      const literal = '${env:CLICKSEC_ROUTE_LITERAL_TEST}';
      await withRoutingCollector(
        binary!,
        make(role, false, false, undefined, literal).config,
        async fixture => {
          await fixture.send('literal', { [literal]: literal });
          await fixture.send('expanded-value', {
            [literal]: 'private-value-must-not-match',
          });
          await fixture.waitFor(
            () => records(fixture.captures, 'a').length === 1,
          );
          expect(records(fixture.captures, 'a')[0].body.stringValue).toBe(
            'literal',
          );
          expect(records(fixture.captures, 'b')).toHaveLength(0);
          expect(
            Reflect.get(attrs(records(fixture.captures, 'a')[0]), literal),
          ).toBe(literal);
        },
      );
    },
  );
  it('keeps disjoint receiver routes isolated', async () => {
    await withRoutingCollector(
      binary!,
      make('edge', true).config,
      async fixture => {
        await fixture.syslog('syslog/pipe-routing-live-a', 'source-a');
        await fixture.syslog('syslog/pipe-routing-live-b', 'source-b');
        await fixture.waitFor(
          () =>
            records(fixture.captures, 'a').length === 1 &&
            records(fixture.captures, 'b').length === 1,
        );
        expect(records(fixture.captures, 'a')[0].body.stringValue).toBe(
          '<34>1 2026-10-06T12:00:00Z fixture-host fixture-app - - - source-a',
        );
        expect(records(fixture.captures, 'b')[0].body.stringValue).toBe(
          '<34>1 2026-10-06T12:00:00Z fixture-host fixture-app - - - source-b',
        );
        expect(
          attrs(records(fixture.captures, 'a')[0])['clicksec.source_name'],
        ).toBe('a');
        expect(
          attrs(records(fixture.captures, 'b')[0])['clicksec.source_name'],
        ).toBe('b');
      },
    );
  });
  it.each(['edge', 'gateway'] as const)(
    'executes fanout, false predicates and matching stop rules on %s',
    async role => {
      await withRoutingCollector(binary!, make(role).config, async fixture => {
        await fixture.send('fanout', { route: 'both' });
        await fixture.send('false', { route: 'neither' });
        await fixture.send('only-a', { route: 'a' });
        await fixture.send('only-b', { route: 'b' });
        await fixture.waitFor(
          () =>
            records(fixture.captures, 'a').length === 2 &&
            records(fixture.captures, 'b').length === 2,
        );
        expect(records(fixture.captures, 'a')[0].body.stringValue).toBe(
          'fanout',
        );
        expect(records(fixture.captures, 'b')[0].body.stringValue).toBe(
          'fanout',
        );
        expect(
          attrs(records(fixture.captures, 'a')[0])['clicksec.event_id'],
        ).toEqual(
          attrs(records(fixture.captures, 'b')[0])['clicksec.event_id'],
        );
        expect(
          attrs(records(fixture.captures, 'a')[0])['clicksec.pipeline_id'],
        ).toBe('routing-live');
        expect(
          records(fixture.captures, 'a').map(record => record.body.stringValue),
        ).toEqual(['fanout', 'only-a']);
        expect(
          records(fixture.captures, 'b').map(record => record.body.stringValue),
        ).toEqual(['fanout', 'only-b']);
      });
      await withRoutingCollector(
        binary!,
        make(role, false, true).config,
        async fixture => {
          await fixture.send('first', { route: 'both' });
          await fixture.waitFor(
            () => records(fixture.captures, 'a').length === 1,
          );
          expect(records(fixture.captures, 'b')).toHaveLength(0);
        },
      );
    },
  );
  it('delivers to the healthy peer while unavailable peer recovers with the same raw identity', async () => {
    await withRoutingCollector(
      binary!,
      make('gateway').config,
      async fixture => {
        fixture.available.set('b', false);
        await fixture.send('outage-raw', { route: 'both' });
        await fixture.waitFor(
          () => records(fixture.captures, 'a').length === 1,
        );
        expect(records(fixture.captures, 'b')).toHaveLength(0);
        fixture.available.set('b', true);
        await fixture.waitFor(
          () => records(fixture.captures, 'b').length === 1,
        );
        expect(records(fixture.captures, 'b')[0].body.stringValue).toBe(
          'outage-raw',
        );
        expect(
          attrs(records(fixture.captures, 'b')[0])['clicksec.event_id'],
        ).toEqual(
          attrs(records(fixture.captures, 'a')[0])['clicksec.event_id'],
        );
        expect(records(fixture.captures, 'a')).toHaveLength(1);
      },
    );
  });
  it.each([
    ['parse/json-v1', { field: 'value' }, 'field', 'value'],
    [
      'parse/auth-json-v1',
      {
        event_type: 'authentication',
        user: 'alice',
        source_ip: '10.0.0.1',
        outcome: 'failure',
      },
      'user.name',
      'alice',
    ],
    [
      'parse/network-json-v1',
      {
        event_type: 'network',
        source_ip: '10.0.0.1',
        destination_ip: '10.0.0.2',
        destination_port: 443,
      },
      'destination.port',
      '443',
    ],
  ] as const)(
    'parses %s additively with original raw body and trusted provenance',
    async (preset, data, key, value) => {
      await withRoutingCollector(
        binary!,
        make('gateway', false, false, preset).config,
        async fixture => {
          const raw = JSON.stringify({
            ...data,
            'clicksec.pipeline_id': 'forged',
            'clicksec.replay_command_id': 'forged',
          });
          await fixture.send(raw, { route: 'a' });
          await fixture.waitFor(
            () => records(fixture.captures, 'a').length === 1,
          );
          const record = records(fixture.captures, 'a')[0];
          expect(record.body.stringValue).toBe(raw);
          expect(Reflect.get(attrs(record), key)).toBe(value);
          expect(attrs(record)['clicksec.pipeline_id']).toBe('routing-live');
          expect(attrs(record)['clicksec.replay_command_id']).toBeUndefined();
          expect(attrs(record)['parser.status']).toBe('parsed');
          await fixture.send('{invalid-json}', { route: 'a' });
          await fixture.waitFor(
            () => records(fixture.captures, 'a').length === 2,
          );
          const malformed = records(fixture.captures, 'a')[1];
          expect(malformed.body.stringValue).toBe('{invalid-json}');
          expect(attrs(malformed)['parser.status']).toBe('unparsed');
        },
      );
    },
  );
});
