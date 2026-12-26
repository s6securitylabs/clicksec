import {
  CLICKSEC_LOG_CONTENT_HASH_SQL,
  renderClickSecSourceTable,
} from '@/clickhouse/clicksecExactRead';
import { createNativeClient } from '@/clickhouse/node';

import { requireExactReadUrl } from './exactReadFixture';

const url = requireExactReadUrl();
const owner = '64b0000000000000000000aa';
const foreign = '64b0000000000000000000bb';
const eventId = 'a'.repeat(64);

describe('physical tenant-bound ClickSec exact read', () => {
  it('returns only owner rows without a caller WHERE and leaves global legacy rows distinct', async () => {
    const client = createNativeClient({ url });
    const database = `clicksec_p3_s63_${process.pid}_${Date.now()}`;
    try {
      await client.command({ query: `CREATE DATABASE ${database}` });
      await client.command({
        query: `CREATE TABLE ${database}.otel_logs (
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
          __clicksec_event_id String MATERIALIZED LogAttributes['clicksec.event_id'],
          __clicksec_team_id String MATERIALIZED LogAttributes['clicksec.team_id'],
          __clicksec_identity_version String MATERIALIZED LogAttributes['clicksec.event_id_version'],
          __clicksec_content_hash String MATERIALIZED ${CLICKSEC_LOG_CONTENT_HASH_SQL},
          __clicksec_ingest_version UInt64 DEFAULT toUnixTimestamp64Nano(now64(9))
        ) ENGINE = MergeTree ORDER BY Timestamp`,
      });
      const stamped = (team: string) => ({
        'clicksec.event_id': eventId,
        'clicksec.event_id_version': 'clicksec.event-id.v1',
        'clicksec.team_id': team,
      });
      await client.insert({
        table: `${database}.otel_logs`,
        format: 'JSONEachRow',
        values: [
          {
            Timestamp: '2026-09-29 00:00:00.000000000',
            Body: 'owner',
            LogAttributes: stamped(owner),
          },
          {
            Timestamp: '2026-09-29 00:00:01.000000000',
            Body: 'foreign',
            LogAttributes: stamped(foreign),
          },
          {
            Timestamp: '2026-09-29 00:00:02.000000000',
            Body: 'legacy',
            LogAttributes: {},
          },
        ],
      });
      const source = (clicksecTeamId?: string) =>
        renderClickSecSourceTable(
          {
            databaseName: database,
            tableName: 'otel_logs',
            clicksecExactRead: 'event-id-v1',
            clicksecTeamId,
          },
          clicksecTeamId == null
            ? { allowUnboundForMaintenance: true }
            : undefined,
        );
      const read = async (clicksecTeamId?: string) => {
        const result = await client.query({
          query: `SELECT Body FROM ${source(clicksecTeamId)} ORDER BY Body`,
          format: 'JSONEachRow',
        });
        return result.json();
      };
      expect(await read()).toEqual([
        { Body: 'foreign' },
        { Body: 'legacy' },
        { Body: 'owner' },
      ]);
      expect(await read(owner)).toEqual([{ Body: 'owner' }]);
      expect(await read(foreign)).toEqual([{ Body: 'foreign' }]);
    } finally {
      await client.command({
        query: `DROP DATABASE IF EXISTS ${database} SYNC`,
      });
      await client.close();
    }
  });
});
