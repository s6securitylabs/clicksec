import { randomBytes, randomUUID } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import {
  inspectHotRetentionAttempt,
  readHotRetentionClock,
  submitPhysicalHotRetention,
} from '@/governance/hotRetentionPhysical';
import { buildHotRetentionCommand } from '@/governance/hotRetentionSql';
import { requireScratchClickHouseUrl } from '@/testSupport/scratchDatabases';

const url = requireScratchClickHouseUrl(
  'CLICKSEC_GOVERNANCE_CH_TEST_URL',
  'CLICKSEC_GOVERNANCE_CH_TEST_ISOLATED',
);

describe('actual retention attempt recovery', () => {
  it('recovers an acknowledged mutation and safely drains an expired unsubmitted attempt', async () => {
    const database = `clicksec_${randomBytes(12).toString('hex')}_${randomBytes(8).toString('hex')}`;
    const client = createNativeClient({ url, log: { level: 127 } });
    const scalar = async (query: string) =>
      (
        await (
          await client.query({ query, format: 'JSONEachRow' })
        ).json<{ value: string }>()
      )[0]!.value;
    try {
      await client.command({
        query: `CREATE DATABASE ${database} ENGINE=Atomic`,
      });
      await client.command({
        query: `CREATE TABLE ${database}.otel_logs (id UInt64, __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)-INTERVAL 2 DAY) ENGINE=MergeTree ORDER BY id`,
      });
      await client.command({
        query: `INSERT INTO ${database}.otel_logs (id) VALUES (1)`,
      });
      await client.command({
        query: `ALTER TABLE ${database}.otel_logs MODIFY COLUMN __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)`,
      });
      await client.command({
        query: `INSERT INTO ${database}.otel_logs (id) VALUES (2)`,
      });
      const clock = await readHotRetentionClock(client, 1);
      const authority = {
        database,
        table: 'otel_logs',
        tableUuid: await scalar(
          `SELECT toString(uuid) AS value FROM system.tables WHERE database='${database}' AND name='otel_logs'`,
        ),
        cutoffNanos: clock.cutoffNanos,
        validUntilNanos: clock.validUntilNanos,
        jobId: randomUUID(),
        attemptId: randomUUID(),
      };
      const unsent = {
        ...authority,
        attemptId: randomUUID(),
        validUntilNanos: '1',
      };
      expect(await inspectHotRetentionAttempt(client, unsent)).toMatchObject({
        state: 'drained',
        expiredRows: '1',
      });
      // A late arrival after the drain cannot affect data when a subsequent
      // policy hold has been admitted: the server-clock admission has expired.
      await client.command(buildHotRetentionCommand(unsent));
      expect(
        await scalar(
          `SELECT toString(sum(id)) AS value FROM ${database}.otel_logs`,
        ),
      ).toBe('3');
      await submitPhysicalHotRetention(client, authority);
      // Discard the write acknowledgement. Recovery observes the mutation,
      // exact owned UUID and real remaining rows, and never submits it again.
      expect(await inspectHotRetentionAttempt(client, authority)).toMatchObject(
        { state: 'complete', expiredRows: '0' },
      );
      expect(
        await scalar(
          `SELECT toString(sum(id)) AS value FROM ${database}.otel_logs`,
        ),
      ).toBe('2');
      await client.command({
        query: `ALTER TABLE ${database}.otel_logs MODIFY COLUMN __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)-INTERVAL 2 DAY`,
      });
      await client.command({
        query: `INSERT INTO ${database}.otel_logs (id) VALUES (4)`,
      });
      await client.command({
        query: `ALTER TABLE ${database}.otel_logs MODIFY COLUMN __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)`,
      });
      await client.command({
        query: `SYSTEM STOP MERGES ${database}.otel_logs`,
      });
      try {
        const pending = { ...authority, attemptId: randomUUID() };
        const command = buildHotRetentionCommand(pending);
        await client.command({
          ...command,
          clickhouse_settings: {
            ...command.clickhouse_settings,
            mutations_sync: '0',
          },
        });
        expect(await inspectHotRetentionAttempt(client, pending)).toEqual({
          state: 'unresolved',
        });
      } finally {
        await client.command({
          query: `SYSTEM START MERGES ${database}.otel_logs`,
        });
      }
      await client.command({
        query: `RENAME TABLE ${database}.otel_logs TO ${database}.original_logs`,
      });
      await client.command({
        query: `CREATE TABLE ${database}.otel_logs AS ${database}.original_logs`,
      });
      await client.command({
        query: `INSERT INTO ${database}.otel_logs (id) VALUES (3)`,
      });
      await expect(
        submitPhysicalHotRetention(client, {
          ...authority,
          attemptId: randomUUID(),
        }),
      ).rejects.toThrow('authority');
      await expect(
        inspectHotRetentionAttempt(client, authority),
      ).rejects.toThrow('authority');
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
