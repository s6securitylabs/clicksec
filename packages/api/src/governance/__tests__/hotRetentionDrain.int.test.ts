import { randomBytes, randomUUID } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import { observeHotRetentionDrain } from '@/governance/hotRetentionDrain';
import { readHotRetentionClock } from '@/governance/hotRetentionPhysical';
import { buildHotRetentionCommand } from '@/governance/hotRetentionSql';
import { requireScratchClickHouseUrl } from '@/testSupport/scratchDatabases';

const url = requireScratchClickHouseUrl(
  'CLICKSEC_GOVERNANCE_CH_TEST_URL',
  'CLICKSEC_GOVERNANCE_CH_TEST_ISOLATED',
);

describe('actual retention request drain', () => {
  it('finds pending mutations after a cross-database move and never touches a replacement', async () => {
    const ownedDatabase = () =>
      `clicksec_${randomBytes(12).toString('hex')}_${randomBytes(8).toString('hex')}`;
    const database = ownedDatabase();
    const movedDatabase = ownedDatabase();
    const client = createNativeClient({ url, log: { level: 127 } });
    let moved = false;
    const scalar = async (query: string) =>
      (
        await (
          await client.query({ query, format: 'JSONEachRow' })
        ).json<{ value: string }>()
      )[0]!.value;
    try {
      for (const name of [database, movedDatabase])
        await client.command({
          query: `CREATE DATABASE ${name} ENGINE=Atomic`,
        });
      await client.command({
        query: `CREATE TABLE ${database}.otel_logs (id UInt64,
          __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)-INTERVAL 2 DAY)
          ENGINE=MergeTree ORDER BY id`,
      });
      await client.command({
        query: `INSERT INTO ${database}.otel_logs (id) VALUES (1)`,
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
      expect(await observeHotRetentionDrain(client, authority)).toBe(false);
      expect(
        await observeHotRetentionDrain(client, {
          ...authority,
          attemptId: randomUUID(),
          validUntilNanos: '1',
        }),
      ).toBe(true);
      await client.command({
        query: `SYSTEM STOP MERGES ${database}.otel_logs`,
      });
      const command = buildHotRetentionCommand(authority);
      await client.command({
        ...command,
        clickhouse_settings: {
          ...command.clickhouse_settings,
          mutations_sync: '0',
        },
      });
      await client.command({
        query: `RENAME TABLE ${database}.otel_logs TO ${movedDatabase}.otel_logs`,
      });
      moved = true;
      await client.command({
        query: `CREATE TABLE ${database}.otel_logs AS ${movedDatabase}.otel_logs`,
      });
      await client.command({
        query: `INSERT INTO ${database}.otel_logs (id) VALUES (900)`,
      });
      const deadline = Date.now() + 20_000;
      while (
        BigInt(
          await scalar(
            'SELECT toString(toUnixTimestamp64Nano(now64(9))) AS value',
          ),
        ) < BigInt(authority.validUntilNanos)
      ) {
        if (Date.now() > deadline)
          throw new Error('Owned request window did not expire');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(await observeHotRetentionDrain(client, authority)).toBe(false);
      await client.command({
        query: `SYSTEM START MERGES ${movedDatabase}.otel_logs`,
      });
      while (!(await observeHotRetentionDrain(client, authority))) {
        if (Date.now() > deadline)
          throw new Error('Owned mutation did not complete');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(
        await scalar(
          `SELECT toString(count()) AS value FROM ${movedDatabase}.otel_logs`,
        ),
      ).toBe('0');
      await client.command({
        query: `DROP TABLE ${movedDatabase}.otel_logs SYNC`,
      });
      expect(await observeHotRetentionDrain(client, authority)).toBe(true);
      // A late original request remains harmless after the drain and cannot
      // gain authority over the same-name replacement table.
      await client.command(command);
      expect(
        await scalar(
          `SELECT toString(sum(id)) AS value FROM ${database}.otel_logs`,
        ),
      ).toBe('900');
      // The late no-op creates a same-marker mutation on the replacement.
      // Its foreign UUID remains ambiguous and cannot authorize a fence release.
      expect(await observeHotRetentionDrain(client, authority)).toBe(false);
    } finally {
      await client
        .command({
          query: `SYSTEM START MERGES ${moved ? movedDatabase : database}.otel_logs`,
        })
        .catch(() => undefined);
      for (const name of [database, movedDatabase])
        await client.command({ query: `DROP DATABASE IF EXISTS ${name} SYNC` });
      await client.close();
    }
  });
});
