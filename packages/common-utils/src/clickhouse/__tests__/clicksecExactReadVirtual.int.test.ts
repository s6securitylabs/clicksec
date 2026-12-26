import { randomUUID } from 'node:crypto';

import {
  clickSecContentHashSql,
  renderClickSecSourceTable,
} from '@/clickhouse/clicksecExactRead';
import { ClickhouseClient, createNativeClient } from '@/clickhouse/node';
import { Metadata, MetadataCache } from '@/core/metadata';
import { ALERT_COUNT_DEFAULT_SELECT } from '@/core/searchChartConfig';
import { DisplayType } from '@/types';

import { requireExactReadUrl } from './exactReadFixture';

const url = requireExactReadUrl();
const owner = '64b0000000000000000000aa';
const foreign = '64b0000000000000000000bb';
const eventId = 'a'.repeat(64);
const timestamp = '2026-10-06 00:00:00.000000000';

const logColumns = `
  Timestamp DateTime64(9), TraceId String DEFAULT '',
  SpanId String DEFAULT '', TraceFlags UInt8 DEFAULT 0,
  SeverityText String DEFAULT '', SeverityNumber UInt8 DEFAULT 0,
  ServiceName String DEFAULT '', Body String,
  ResourceSchemaUrl String DEFAULT '',
  ResourceAttributes Map(String, String) DEFAULT map(),
  ScopeSchemaUrl String DEFAULT '', ScopeName String DEFAULT '',
  ScopeVersion String DEFAULT '',
  ScopeAttributes Map(String, String) DEFAULT map(),
  LogAttributes Map(String, String), EventName String DEFAULT '',
  LogAttributeItems Array(String) ALIAS arrayMap(k -> concat(k, '=', LogAttributes[k]), mapKeys(LogAttributes)),
  __clicksec_event_id String MATERIALIZED LogAttributes['clicksec.event_id'],
  __clicksec_team_id String MATERIALIZED LogAttributes['clicksec.team_id'],
  __clicksec_identity_version String MATERIALIZED LogAttributes['clicksec.event_id_version'],
  __clicksec_content_hash String DEFAULT '',
  __clicksec_ingest_version UInt64 DEFAULT 1`;
const traceColumns = `
  Timestamp DateTime64(9), TraceId String DEFAULT '',
  SpanId String DEFAULT '', ParentSpanId String DEFAULT '',
  TraceState String DEFAULT '', SpanName String, SpanKind String DEFAULT '',
  ServiceName String DEFAULT '',
  ResourceAttributes Map(String, String) DEFAULT map(),
  ScopeName String DEFAULT '', ScopeVersion String DEFAULT '',
  SpanAttributes Map(String, String), Duration UInt64 DEFAULT 0,
  StatusCode String DEFAULT '', StatusMessage String DEFAULT '',
  "Events.Timestamp" Array(DateTime64(9)) DEFAULT [],
  "Events.Name" Array(String) DEFAULT [],
  "Events.Attributes" Array(Map(String, String)) DEFAULT [],
  "Links.TraceId" Array(String) DEFAULT [],
  "Links.SpanId" Array(String) DEFAULT [],
  "Links.TraceState" Array(String) DEFAULT [],
  "Links.Attributes" Array(Map(String, String)) DEFAULT [],
  "__hdx_materialized_rum.sessionId" String MATERIALIZED ResourceAttributes['rum.sessionId']`;

describe('physical exact-read search row identifiers', () => {
  it.each([
    ['logs', false],
    ['logs', true],
    ['traces', false],
    ['traces', true],
  ] as const)(
    'retains native %s row pivots with block columns enabled=%s',
    async (signal, blocks) => {
      const client = createNativeClient({ url });
      const database = `clicksec_virtual_${randomUUID().replaceAll('-', '')}`;
      const isTrace = signal === 'traces';
      const tableName = isTrace ? 'otel_traces' : 'otel_logs';
      const physical = `${database}.${tableName}`;
      const nameColumn = isTrace ? 'SpanName' : 'Body';
      const attributesColumn = isTrace ? 'SpanAttributes' : 'LogAttributes';
      const identityVersion = isTrace
        ? 'clicksec.transport-id.v0'
        : 'clicksec.event-id.v1';
      const row = (name: string, team: string, version = identityVersion) => ({
        Timestamp: timestamp,
        [nameColumn]: name,
        [attributesColumn]: {
          environment: 'private-evaluation',
          'clicksec.team_id': team,
          ...(version && {
            'clicksec.event_id': eventId,
            'clicksec.event_id_version': version,
          }),
        },
        ResourceAttributes: {
          service: 'retained-native-payload',
          ...(isTrace && { 'rum.sessionId': 'native-owned-session' }),
        },
      });
      try {
        await client.command({ query: `CREATE DATABASE ${database}` });
        await client.command({
          query: `CREATE TABLE ${physical} (
            ${isTrace ? traceColumns : logColumns}
          ) ENGINE=MergeTree ORDER BY Timestamp${
            blocks
              ? ' SETTINGS enable_block_number_column=1, enable_block_offset_column=1'
              : ''
          }`,
        });
        const empty = await client.query({
          query: `SELECT count() AS count FROM ${renderClickSecSourceTable({
            databaseName: database,
            tableName,
            clicksecExactRead: isTrace ? 'transport-id-v0' : 'event-id-v1',
            clicksecTeamId: owner,
          })}`,
          format: 'JSONEachRow',
        });
        expect(Number((await empty.json<{ count: string }>())[0].count)).toBe(
          0,
        );
        await client.insert({
          table: physical,
          format: 'JSONEachRow',
          values: [
            row('owner', owner),
            row('owner', owner),
            row('foreign', foreign),
            row('legacy', owner, ''),
            row('legacy', owner, ''),
            row('unknown one', owner, 'future.identity.v9'),
            row('unknown two', owner, 'future.identity.v9'),
          ],
        });
        const exact = renderClickSecSourceTable({
          databaseName: database,
          tableName,
          clicksecExactRead: isTrace ? 'transport-id-v0' : 'event-id-v1',
          clicksecTeamId: owner,
        });
        if (!isTrace) {
          const predicate =
            "Body = 'owner' AND has(LogAttributeItems, concat('environment', '=', 'private-evaluation'))";
          const physicalRows = await (
            await client.query({
              query: `SELECT Body FROM ${physical} WHERE ${predicate}`,
              format: 'JSONEachRow',
            })
          ).json();
          expect(physicalRows).toEqual([{ Body: 'owner' }, { Body: 'owner' }]);
          const exactRows = await (
            await client.query({
              query: `SELECT Body FROM ${exact} WHERE ${predicate}`,
              format: 'JSONEachRow',
            })
          ).json();
          expect(exactRows).toEqual([{ Body: 'owner' }]);
          const exactCount = await (
            await client.query({
              query: `SELECT count() AS count FROM ${exact} WHERE ${predicate}`,
              format: 'JSONEachRow',
            })
          ).json<{ count: string }>();
          expect(Number(exactCount[0].count)).toBe(1);
        }
        const identifiers = blocks
          ? '_part, _part_offset, _block_number, _block_offset'
          : '_part, _part_offset';
        const result = await client.query({
          query: `SELECT ${nameColumn} AS name, ResourceAttributes, ${identifiers}
            FROM ${exact} ORDER BY name`,
          format: 'JSONEachRow',
        });
        const rows = await result.json<{
          name: string;
          ResourceAttributes: Record<string, string>;
          _part: string;
          _part_offset: string;
          _block_number?: string;
          _block_offset?: string;
        }>();
        expect(rows.map(row => row.name)).toEqual([
          'legacy',
          'legacy',
          'owner',
          'unknown one',
          'unknown two',
        ]);
        expect(rows.every(row => row.ResourceAttributes.service)).toBe(true);
        const emptyWindow = await client.query({
          query: `SELECT count() AS count FROM ${exact}
            WHERE Timestamp >= toDateTime64('2026-10-07 00:00:00', 9)`,
          format: 'JSONEachRow',
        });
        expect(
          Number((await emptyWindow.json<{ count: string }>())[0].count),
        ).toBe(0);
        const from = {
          databaseName: database,
          tableName,
          clicksecExactRead: isTrace ? 'transport-id-v0' : 'event-id-v1',
          clicksecTeamId: owner,
        } as const;
        const hash = clickSecContentHashSql(from);
        const collisionRows = await (
          await client.query({
            query: `SELECT count() AS count FROM (
              SELECT 1 FROM ${physical}
              WHERE ${attributesColumn}['clicksec.event_id'] != ''
                AND ${attributesColumn}['clicksec.event_id_version'] = '${identityVersion}'
                AND ${attributesColumn}['clicksec.team_id'] = '${owner}'
              GROUP BY ${attributesColumn}['clicksec.team_id'], ${attributesColumn}['clicksec.event_id']
              HAVING uniqExact(${hash}) > 1
                OR uniqExact(${attributesColumn}['clicksec.event_id_version']) > 1
              LIMIT 1)`,
            format: 'JSONEachRow',
          })
        ).json<{ count: string | number }>();
        expect(collisionRows).toHaveLength(1);
        expect(Number(collisionRows[0].count)).toBe(0);

        if (isTrace) {
          const materializedQuery = (table: string) =>
            `SELECT DISTINCT \`__hdx_materialized_rum.sessionId\` AS sessionId
              FROM ${table} WHERE SpanName = 'owner'
                AND SpanAttributes['clicksec.team_id'] = '${owner}'`;
          const physicalSession = await (
            await client.query({
              query: materializedQuery(physical),
              format: 'JSONEachRow',
            })
          ).json<{ sessionId: string }>();
          expect(physicalSession).toEqual([
            { sessionId: 'native-owned-session' },
          ]);
          const exactSession = await client
            .query({
              query: materializedQuery(exact),
              format: 'JSONEachRow',
            })
            .then(result => result.json<{ sessionId: string }>())
            .catch(error => {
              throw new Error(
                `ClickSec native materialized exact-read failed after physical value and zero collisions (code=${String(error?.code ?? 'unknown')}): ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            });
          expect(exactSession).toEqual(physicalSession);
        }

        const chartClient = new ClickhouseClient({
          host: url,
          username: 'default',
          password: '',
        });
        try {
          const metadata = new Metadata(chartClient, new MetadataCache());
          for (const [start, end, expected] of [
            ['2026-10-06T00:00:00.000Z', '2026-10-06T00:01:00.000Z', 1],
            ['2026-10-06T00:01:00.000Z', '2026-10-06T00:02:00.000Z', 0],
          ] as const) {
            const chart = await chartClient
              .queryChartConfig({
                config: {
                  connection: 'native-owned-exact-read',
                  displayType: DisplayType.Line,
                  from,
                  timestampValueExpression: 'Timestamp',
                  dateRange: [new Date(start), new Date(end)],
                  dateRangeStartInclusive: true,
                  dateRangeEndInclusive: false,
                  granularity: '1 minute',
                  select: ALERT_COUNT_DEFAULT_SELECT.map(select => ({
                    ...select,
                    alias: '__hdx_value',
                  })),
                  where: `${nameColumn} = 'owner'`,
                  whereLanguage: 'sql',
                },
                metadata,
                querySettings: undefined,
              })
              .catch(error => {
                throw new Error(
                  `ClickSec native bucketed query failed after canonical collision count 0: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                );
              });
            if (expected === 0) {
              expect(chart.data).toEqual([]);
            } else {
              expect(chart.data).toHaveLength(1);
              expect(Number(chart.data[0].__hdx_value)).toBe(expected);
            }
          }
        } finally {
          await chartClient.close();
        }
        const selected = rows.find(row => row.name === 'owner');
        if (!selected) throw new Error('Owner row was not returned');
        const predicate = blocks
          ? `_block_number=${selected._block_number} AND _block_offset=${selected._block_offset}`
          : `_part='${selected._part}' AND _part_offset=${selected._part_offset}`;
        const pivot = await client.query({
          query: `SELECT ${nameColumn} AS name FROM ${exact} WHERE ${predicate}`,
          format: 'JSONEachRow',
        });
        expect(await pivot.json()).toEqual([{ name: 'owner' }]);
        await client.insert({
          table: physical,
          format: 'JSONEachRow',
          values: [row('conflicting owner', owner)],
        });
        await expect(
          client.query({
            query: `SELECT ${nameColumn} FROM ${exact}
              WHERE ${nameColumn}='owner' LIMIT 1`,
            format: 'JSONEachRow',
          }),
        ).rejects.toThrow('ClickSec exact-read collision');
      } finally {
        await client.command({
          query: `DROP DATABASE IF EXISTS ${database} SYNC`,
        });
        await client.close();
      }
    },
  );
});
