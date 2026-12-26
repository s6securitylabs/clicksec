import { randomBytes, randomUUID } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import {
  buildHotRetentionCommand,
  observeHotRetentionMutation,
} from '@/governance/hotRetentionSql';
import { requireScratchClickHouseUrl } from '@/testSupport/scratchDatabases';

const url = requireScratchClickHouseUrl(
  'CLICKSEC_GOVERNANCE_CH_TEST_URL',
  'CLICKSEC_GOVERNANCE_CH_TEST_ISOLATED',
);

/** Primitive proof only. The job acceptance fixture separately uses the
 * normal product provisioner, protected eight-table schema and policy fence.
 */
describe('actual UUID-bound hot-retention mutation primitive', () => {
  it('expires by storage receipt, observes a lost reply and leaves a replaced table untouched', async () => {
    const database = `clicksec_${randomBytes(12).toString('hex')}_${randomBytes(8).toString('hex')}`;
    const client = createNativeClient({ url, log: { level: 127 } });
    const scalar = async (query: string) => {
      const rows = await (
        await client.query({ query, format: 'JSONEachRow' })
      ).json<{ value: string }>();
      const value = rows.at(0)?.value;
      if (value == null) throw new Error('Expected one actual scalar');
      return value;
    };
    try {
      await client.command({
        query: `CREATE DATABASE ${database} ENGINE=Atomic`,
      });
      await client.command({
        query: `CREATE TABLE ${database}.otel_logs (id UInt64, Timestamp DateTime64(9), __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)-INTERVAL 2 DAY) ENGINE=MergeTree ORDER BY id`,
      });
      await client.command({
        query: `INSERT INTO ${database}.otel_logs (id,Timestamp) VALUES (1,now64(9))`,
      });
      await client.command({
        query: `ALTER TABLE ${database}.otel_logs MODIFY COLUMN __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)`,
      });
      await client.command({
        query: `INSERT INTO ${database}.otel_logs (id,Timestamp) VALUES (2,'2000-01-01 00:00:00')`,
      });
      const tableUuid = await scalar(
        `SELECT toString(uuid) AS value FROM system.tables WHERE database='${database}' AND name='otel_logs'`,
      );
      const cutoffNanos = await scalar(
        'SELECT toString(toUnixTimestamp64Nano(now64(9)-INTERVAL 1 DAY)) AS value',
      );
      const validUntilNanos = await scalar(
        'SELECT toString(toUnixTimestamp64Nano(now64(9)+INTERVAL 30 SECOND)) AS value',
      );
      const authority = {
        database,
        table: 'otel_logs',
        tableUuid,
        cutoffNanos,
        validUntilNanos,
        jobId: randomUUID(),
        attemptId: randomUUID(),
      };
      // A delayed request whose server-clock admission expired must be a
      // no-op even if it arrives after recovery permits a subsequent hold.
      await client.command(
        buildHotRetentionCommand({
          ...authority,
          validUntilNanos: '1',
          attemptId: randomUUID(),
        }),
      );
      expect(
        await scalar(
          `SELECT toString(sum(id)) AS value FROM ${database}.otel_logs`,
        ),
      ).toBe('3');
      const command = buildHotRetentionCommand(authority);
      await client.command(command);
      // Discard the acknowledgement and recover using the actual marker.
      const observations = await (
        await client.query({
          query:
            'SELECT mutation_id, command, is_done, parts_to_do, latest_fail_reason, (SELECT toString(uuid) FROM system.tables WHERE database={database:String} AND name={table:String}) AS table_uuid FROM system.mutations WHERE database={database:String} AND table={table:String} AND position(command,{marker:String})>0 LIMIT 2',
          query_params: {
            database,
            table: 'otel_logs',
            marker: command.query_id,
          },
          format: 'JSONEachRow',
        })
      ).json();
      expect(
        observeHotRetentionMutation(observations, command.query_id, tableUuid)
          .state,
      ).toBe('complete');
      expect(
        await scalar(
          `SELECT toString(sum(id)) AS value FROM ${database}.otel_logs`,
        ),
      ).toBe('2');
      await client.command({
        query: `RENAME TABLE ${database}.otel_logs TO ${database}.original_logs`,
      });
      await client.command({
        query: `CREATE TABLE ${database}.otel_logs AS ${database}.original_logs`,
      });
      await client.command({
        query: `ALTER TABLE ${database}.otel_logs MODIFY COLUMN __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)-INTERVAL 2 DAY`,
      });
      await client.command({
        query: `INSERT INTO ${database}.otel_logs (id,Timestamp) VALUES (3,now64(9))`,
      });
      await client.command(
        buildHotRetentionCommand({ ...authority, attemptId: randomUUID() }),
      );
      expect(
        await scalar(
          `SELECT toString(sum(id)) AS value FROM ${database}.otel_logs`,
        ),
      ).toBe('3');
    } finally {
      await client.command({
        query: `DROP DATABASE IF EXISTS ${database} SYNC`,
      });
      await client.close();
    }
  });
});
