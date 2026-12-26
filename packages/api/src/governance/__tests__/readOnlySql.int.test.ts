import { ReadOnlyClickhouseClient } from '@/governance/readOnlyClickhouseClient';
import {
  assertOwnData,
  OWN_TABLE_FUNCTIONS,
} from '@/governance/readOnlySqlSources';
import { requireScratchClickHouseUrl } from '@/testSupport/scratchDatabases';

const url = requireScratchClickHouseUrl(
  'CLICKSEC_GOVERNANCE_CH_TEST_URL',
  'CLICKSEC_GOVERNANCE_CH_TEST_ISOLATED',
);

describe('actual protected client metadata and read execution', () => {
  it('warms system settings and reads metadata while retaining readonly mode and lexical refusal', async () => {
    const client = new ReadOnlyClickhouseClient({
      host: url,
      username: 'default',
      password: '',
      requestTimeout: 15000,
    });
    try {
      const result = await client.query({
        query:
          "SELECT getSetting('readonly') AS mode, (SELECT count() FROM system.settings) AS settings_count",
        format: 'JSONEachRow',
        connectionId: 'clicksec-qualified-metadata-proof',
      });
      const rows = await result.json<{
        mode: string | number;
        settings_count: string | number;
      }>();
      expect(Number(rows.at(0)?.mode)).toBe(2);
      expect(Number(rows.at(0)?.settings_count)).toBeGreaterThan(100);
      const metadata = await client.query({
        query: 'DESCRIBE TABLE system.settings',
        format: 'JSONEachRow',
      });
      const columns = await metadata.json<{ name: string }>();
      expect(columns.some(column => column.name === 'name')).toBe(true);
      for (const query of [
        'SYSTEM FLUSH LOGS',
        'SET readonly=0',
        'SELECT 1; SYSTEM FLUSH LOGS',
        "SELECT 1 INTO OUTFILE '/tmp/clicksec-sql-guard-proof-denied'",
        'WITH 1 AS x INSERT INTO system.settings SELECT x',
        'EXPLAIN INSERT INTO system.settings VALUES (1)',
      ])
        await expect(client.query({ query })).rejects.toThrow(
          'Only a single read query',
        );
    } finally {
      await client.close();
    }
  });

  it('knows every table function of this ClickHouse version', async () => {
    const client = new ReadOnlyClickhouseClient({
      host: url,
      username: 'default',
      password: '',
      requestTimeout: 15000,
    });
    try {
      const names = async (query: string) => {
        const result = await client.query({ query, format: 'JSONEachRow' });
        const rows = await result.json<{ name: string }>();
        return rows.map(row => row.name);
      };
      const refused = (name: string) => {
        try {
          assertOwnData(name);
          return false;
        } catch {
          return true;
        }
      };
      const unknown = (await names('SELECT name FROM system.table_functions'))
        .filter(name => !OWN_TABLE_FUNCTIONS.includes(name))
        .filter(name => !refused(name));
      // Decide for each new one: refuse it, or add it to OWN_TABLE_FUNCTIONS.
      expect(unknown).toEqual([]);
      // Ordinary functions that are refused. None may be refused by mistake.
      const ordinary = await names('SELECT name FROM system.functions');
      expect(
        ordinary
          .filter(refused)
          .filter(name => !/^ai/i.test(name))
          .sort(),
      ).toEqual(['catboostEvaluate', 'file', 'fuzzQuery']);
      for (const name of OWN_TABLE_FUNCTIONS)
        expect(() => assertOwnData(name)).not.toThrow();
    } finally {
      await client.close();
    }
  });
});
