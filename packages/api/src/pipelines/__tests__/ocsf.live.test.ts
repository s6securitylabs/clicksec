import {
  type CapturedValue,
  withRoutingCollector,
} from '@/pipelines/testSupport/routingCollectorFixture';
import { compileRoutingFixture } from '@/pipelines/testSupport/routingPipelineFixture';

const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
const live = binary ? describe : describe.skip;
const decode = (value: CapturedValue): unknown =>
  value.kvlistValue
    ? Object.fromEntries(
        value.kvlistValue.values.map(item => [item.key, decode(item.value)]),
      )
    : (value.stringValue ??
      (value.intValue === undefined
        ? value.doubleValue
        : Number(value.intValue)));

live('pinned OCSF semantic mappings', () => {
  it.each([
    [
      'ocsf/auth-json-v1',
      {
        event_type: 'authentication',
        action: 'logon',
        user: 'alice',
        destination_ip: '10.0.0.2',
      },
      3002,
      3,
      1,
    ],
    [
      'ocsf/network-json-v1',
      {
        event_type: 'network',
        action: 'traffic',
        source_ip: '10.0.0.1',
        destination_ip: '10.0.0.2',
        destination_port: 443,
      },
      4001,
      4,
      6,
    ],
  ] as const)(
    'executes %s, preserves raw/identity and leaves unsupported inputs unclassified',
    async (preset, event, classUid, categoryUid, activityId) => {
      await withRoutingCollector(
        binary!,
        compileRoutingFixture('gateway', false, false, preset).config,
        async fixture => {
          const raw = JSON.stringify({
            ...event,
            product_name: 'fixture-audit',
            product_vendor: 'Fixture',
            severity: 'high',
            outcome: 'failure',
          });
          await fixture.send(raw, { route: 'a' });
          await fixture.send(
            JSON.stringify({ ...event, action: 'unknown-action' }),
            { route: 'a' },
          );
          await fixture.waitFor(
            () =>
              fixture.captures.flatMap(capture => capture.records).length === 2,
          );
          const records = fixture.captures.flatMap(capture => capture.records);
          const attributes = Object.fromEntries(
            records[0].attributes.map(item => [item.key, decode(item.value)]),
          );
          expect(records[0].body.stringValue).toBe(raw);
          expect(attributes['ocsf.mapping_status']).toBe('classified');
          expect(attributes.ocsf).toMatchObject({
            class_uid: classUid,
            category_uid: categoryUid,
            activity_id: activityId,
            type_uid: classUid * 100 + activityId,
            severity_id: 4,
            status_id: 2,
            metadata: {
              version: '1.8.0',
              product: { name: 'fixture-audit', vendor_name: 'Fixture' },
              original_event_uid: attributes['clicksec.event_id'],
            },
            dst_endpoint: { ip: '10.0.0.2' },
          });
          if (typeof attributes.ocsf !== 'object' || attributes.ocsf === null)
            throw new Error('Expected OCSF object');
          expect(Reflect.get(attributes.ocsf, 'time')).toBeGreaterThan(0);
          const unsupported = Object.fromEntries(
            records[1].attributes.map(item => [item.key, decode(item.value)]),
          );
          expect(unsupported.ocsf).toBeUndefined();
          expect(unsupported['ocsf.mapping_status']).toBe('unclassified');
        },
      );
    },
  );
});
