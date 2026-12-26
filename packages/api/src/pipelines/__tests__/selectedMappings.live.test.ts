import { SELECTED_SECURITY_MAPPINGS } from '@hyperdx/common-utils/dist/clicksec/securityMappings';

import {
  type CapturedValue,
  type RouteCapture,
  withRoutingCollector,
} from '@/pipelines/testSupport/routingCollectorFixture';
import { compileRoutingFixture } from '@/pipelines/testSupport/routingPipelineFixture';

import fixtures from './fixtures/selectedMappings.json';

const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
const live = binary ? describe : describe.skip;
// Preserve int64 evidence as strings. Only small semantic numbers become Number.
const decode = (
  value: CapturedValue & {
    boolValue?: boolean;
    arrayValue?: { values: CapturedValue[] };
  },
): unknown =>
  value.kvlistValue
    ? Object.fromEntries(
        value.kvlistValue.values.map(item => [item.key, decode(item.value)]),
      )
    : value.arrayValue
      ? value.arrayValue.values.map(decode)
      : (value.stringValue ??
        value.boolValue ??
        (value.intValue === undefined
          ? value.doubleValue
          : Number.isSafeInteger(Number(value.intValue))
            ? Number(value.intValue)
            : value.intValue));

live('selected source formats on the real Collector', () => {
  it.each(Object.keys(SELECTED_SECURITY_MAPPINGS))(
    '%s preserves every retained body and classifies only admitted content',
    async preset => {
      const cases = fixtures.cases.filter(item => item.preset === preset);
      await withRoutingCollector(
        binary!,
        compileRoutingFixture('gateway', false, false, preset).config,
        async fixture => {
          const nativeTime = '1792406096987654321';
          for (const item of cases)
            await fixture.send(
              item.body,
              {
                route: 'a',
                'fixture.case': item.id,
                ...item.attributes,
              } as Record<string, string>,
              'record',
              nativeTime,
            );
          await fixture.waitFor(
            () =>
              fixture.captures.flatMap(capture => capture.records).length ===
              cases.length,
          );

          const records = fixture.captures.flatMap(capture => capture.records);
          expect(records).toHaveLength(cases.length);
          for (const item of cases) {
            const record = records.find(record =>
              record.attributes.some(
                attr =>
                  attr.key === 'fixture.case' &&
                  attr.value.stringValue === item.id,
              ),
            );
            expect({ id: item.id, present: !!record }).toEqual({
              id: item.id,
              present: true,
            });
            const attrs = Object.fromEntries(
              record!.attributes.map(attr => [attr.key, decode(attr.value)]),
            );
            const marker = `clicksec.mapping.${preset.slice('security/'.length)}`;
            expect({ id: item.id, body: record!.body.stringValue }).toEqual({
              id: item.id,
              body: item.body,
            });
            expect(
              Buffer.from(record!.body.stringValue!).equals(
                Buffer.from(item.body),
              ),
            ).toBe(true);
            expect(record!.timeUnixNano).toBe(nativeTime);
            expect({ id: item.id, status: attrs[`${marker}.status`] }).toEqual({
              id: item.id,
              status:
                'ocsf' in item.attributes
                  ? 'preserved'
                  : item.classified
                    ? 'classified'
                    : 'unclassified',
            });
            expect(attrs[`${marker}.version`]).toBe(1);
            expect({ id: item.id, attrs }).toMatchObject({
              id: item.id,
              attrs: item.expected,
            });
            expect(attrs).toMatchObject(item.attributes);
            for (const key of item.absent)
              expect({ id: item.id, key, value: attrs[key] }).toEqual({
                id: item.id,
                key,
                value: undefined,
              });
            expect(attrs['clicksec.team_id']).not.toBe('forged');
            expect(attrs.MESSAGE).toBeUndefined();
            if (!item.classified) {
              for (const key of [
                'ocsf',
                'event.category',
                'event.outcome',
                'source.ip',
                'dns.type',
                `${marker}.time_unix_nano`,
              ])
                expect({ id: item.id, key, value: attrs[key] }).toEqual({
                  id: item.id,
                  key,
                  value: undefined,
                });
            } else {
              expect(attrs[`${marker}.time_unix_nano`]).toBe(
                item.sourceTimeUnixNano,
              );
            }
          }
        },
      );
    },
  );
});

live('selected mapping filter accounting', () => {
  it.each(Object.keys(SELECTED_SECURITY_MAPPINGS))(
    '%s keeps unknowns unless explicitly filtered',
    async preset => {
      const valid = fixtures.cases.find(
        item => item.preset === preset && item.classified,
      )!;
      const unknown = fixtures.cases.find(
        item => item.preset === preset && !item.classified,
      )!;
      const compiled = compileRoutingFixture('gateway', false, false, [
        { preset: preset as keyof typeof SELECTED_SECURITY_MAPPINGS },
        {
          preset: 'filter/drop',
          scope: 'record',
          attribute: 'fixture.filter',
          values: ['drop'],
        },
      ]);
      let captures: RouteCapture[] = [];
      let acknowledged = 0;
      await withRoutingCollector(binary!, compiled.config, async fixture => {
        captures = fixture.captures;
        for (const [id, body, filter] of [
          ['kept-valid', valid.body, 'keep'],
          ['kept-unknown', unknown.body, 'keep'],
          ['explicit-drop', valid.body, 'drop'],
        ]) {
          await fixture.send(body, {
            route: 'a',
            'fixture.case': id,
            'fixture.filter': filter,
          });
          acknowledged += 1;
        }
        await fixture.waitFor(
          () => captures.flatMap(capture => capture.records).length === 2,
        );
      });
      // Count after clean Collector shutdown, including its final export flush.
      const records = captures.flatMap(capture => capture.records);
      expect({
        acknowledged,
        exported: records.length,
        explicitlyFiltered: acknowledged - records.length,
      }).toEqual({ acknowledged: 3, exported: 2, explicitlyFiltered: 1 });
      expect(records.map(record => record.body.stringValue)).toEqual([
        valid.body,
        unknown.body,
      ]);
      const attrs = records.map(record =>
        Object.fromEntries(
          record.attributes.map(attr => [attr.key, decode(attr.value)]),
        ),
      );
      expect(attrs.map(value => value['fixture.case'])).toEqual([
        'kept-valid',
        'kept-unknown',
      ]);
      expect(
        attrs[1][`clicksec.mapping.${preset.slice('security/'.length)}.status`],
      ).toBe('unclassified');
      expect(attrs[1].ocsf).toBeUndefined();
    },
  );
});
