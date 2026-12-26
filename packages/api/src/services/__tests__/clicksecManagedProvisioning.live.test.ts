import { randomUUID } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import type { ManagedProvisioningConfig } from '@/services/provisioning/managedProvisioningConfig';
import {
  ensureManagedStorage,
  retireManagedGeneration,
} from '@/services/provisioning/managedStorage';
import {
  loadPrivateRegistry,
  savePrivateRegistry,
} from '@/services/provisioning/privateRegistryStore';
import { provisionManagedTenant } from '@/services/provisioning/provisionManagedTenant';
import {
  createOwnedFileFixture,
  readManagedSchemaSeed,
} from '@/testSupport/ownedFileFixture';

import { assertManagedExecutorOwnership } from './clicksecManagedProvisioningAssertions';

const url = process.env.CLICKSEC_MANAGED_PROVISIONING_PROOF_URL;
if (
  url &&
  (process.env.CLICKSEC_MANAGED_PROVISIONING_PROOF_ISOLATED !== '1' ||
    !['127.0.0.1', 'localhost'].includes(new URL(url).hostname))
)
  throw new Error(
    'Provisioning proof requires an explicitly isolated loopback fixture',
  );
const live = url ? describe : describe.skip;
const tables = [
  'otel_logs',
  'otel_traces',
  'otel_metrics_gauge',
  'otel_metrics_sum',
  'otel_metrics_histogram',
  'otel_metrics_exponential_histogram',
  'otel_metrics_summary',
  'hyperdx_sessions',
];
const teams = ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012'];

live('real managed team provisioning', () => {
  jest.setTimeout(60_000);
  it('creates TTL-free owned schemas and enforces fresh physical grants across all signal tables', async () => {
    const fixture = await createOwnedFileFixture('clicksec-provision-live-');
    const registryFile = fixture.path('registry.json');
    const schemaDirectory = fixture.path('seed');
    await fixture.mkdir(schemaDirectory, { mode: 0o700 });
    for (const name of [
      '00002_otel_logs.sql',
      '00003_otel_metrics.sql',
      '00004_hyperdx_sessions.sql',
      '00005_otel_traces.sql',
      '00009_clicksec_event_dedup.sql',
      '00012_clicksec_archive_receipts.sql',
    ])
      await fixture.write(
        fixture.path(`seed/${name}`),
        await readManagedSchemaSeed(name),
        { mode: 0o600 },
      );
    const config: ManagedProvisioningConfig = {
      version: 1,
      host: url!,
      endpoint: process.env.CLICKSEC_MANAGED_PROVISIONING_PROOF_ENDPOINT!,
      username: 'cs_provision_admin',
      password: 'local-private-admin-proof-only-20261006',
      schemaDirectory,
      filesystem: 'local-posix',
      limits: {
        maxMemoryBytes: 1024 ** 3,
        maxExecutionSeconds: 30,
        maxConcurrentQueries: 4,
        maxThreads: 2,
        queriesPerHour: 10_000,
      },
    };
    const admin = createNativeClient({
      url: config.host,
      username: config.username,
      password: config.password,
      log: { level: 127 },
    });
    const clients: ReturnType<typeof createNativeClient>[] = [];
    try {
      const effects = {
        host: config.host,
        endpoint: config.endpoint,
        load: () => loadPrivateRegistry(registryFile),
        save: (value: Awaited<ReturnType<typeof loadPrivateRegistry>>) =>
          savePrivateRegistry(registryFile, value),
        beginAudit: async () => {},
        completeAudit: async () => {},
        ensureStorage: (tenant: Parameters<typeof ensureManagedStorage>[0]) =>
          ensureManagedStorage(tenant, admin, config),
        ensureMetadata: async () => {},
        retire: (
          tenant: Parameters<typeof retireManagedGeneration>[1],
          retired: Parameters<typeof retireManagedGeneration>[2],
        ) => retireManagedGeneration(admin, tenant, retired),
      };
      const a = await provisionManagedTenant(teams[0], {}, effects);
      const b = await provisionManagedTenant(teams[1], {}, effects);
      for (const tenant of [a, b]) {
        const reader = createNativeClient({
          url: config.host,
          ...tenant.active!.reader,
          log: { level: 127 },
        });
        const writer = createNativeClient({
          url: config.host,
          ...tenant.active!.writer,
          log: { level: 127 },
        });
        clients.push(reader, writer);
        await (
          await reader.query({
            query: 'SELECT 1',
            clickhouse_settings: { date_time_output_format: 'iso' },
          })
        ).json();
        await expect(
          reader.query({
            query: 'SELECT 1',
            clickhouse_settings: { readonly: '0' },
          }),
        ).rejects.toThrow(/constraint|readonly/i);
        await expect(
          reader.query({
            query: 'SELECT 1',
            clickhouse_settings: {
              max_memory_usage: String(2 * config.limits.maxMemoryBytes),
            },
          }),
        ).rejects.toThrow(/constraint|shouldn't be greater/i);
        const foreign = tenant.teamId === a.teamId ? b : a;
        for (const table of tables) {
          const schema = await (
            await admin.query({
              query: `SHOW CREATE TABLE ${tenant.database}.${table}`,
              format: 'JSONEachRow',
            })
          ).json<{ statement: string }>();
          expect(schema[0].statement).not.toMatch(/\bTTL\b/);
          await writer.command({
            query: `INSERT INTO ${tenant.database}.${table} (${table.startsWith('otel_metrics') ? 'TimeUnix' : 'Timestamp'}) VALUES ('2020-01-01 00:00:00')`,
          });
          const count = await (
            await reader.query({
              query: `SELECT count() AS count FROM ${tenant.database}.${table}`,
              format: 'JSONEachRow',
            })
          ).json<{ count: string | number }>();
          expect(Number(count[0].count)).toBe(1);
          const receipt = await (
            await reader.query({
              query: `SELECT countIf(__clicksec_received_at > now64(9) - INTERVAL 1 HOUR) AS current FROM ${tenant.database}.${table}`,
              format: 'JSONEachRow',
            })
          ).json<{ current: number | string }>();
          expect(Number(receipt[0].current)).toBe(1);
          await expect(
            writer.command({
              query: `INSERT INTO ${tenant.database}.${table} (${table.startsWith('otel_metrics') ? 'TimeUnix' : 'Timestamp'}, __clicksec_received_at) SETTINGS insert_allow_materialized_columns = 1 VALUES ('2020-01-01 00:00:00', '2020-01-01 00:00:00')`,
            }),
          ).rejects.toThrow(
            /constraint|readonly|(?:should not|cannot) be changed/i,
          );
          await expect(
            reader.query({
              query: `SELECT * FROM ${foreign.database}.${table}`,
            }),
          ).rejects.toThrow(/Not enough privileges|ACCESS_DENIED/);
          await expect(
            writer.query({
              query: `SELECT * FROM ${tenant.database}.${table}`,
            }),
          ).rejects.toThrow(/Not enough privileges|ACCESS_DENIED/);
          await expect(
            writer.command({
              query: `INSERT INTO ${foreign.database}.${table} (${table.startsWith('otel_metrics') ? 'TimeUnix' : 'Timestamp'}) VALUES ('2020-01-01 00:00:00')`,
            }),
          ).rejects.toThrow(/Not enough privileges|ACCESS_DENIED/);
        }
      }
      await expect(
        ensureManagedStorage(
          {
            ...a,
            databaseUuid: randomUUID(),
            active: a.active!,
          },
          admin,
          config,
        ),
      ).rejects.toThrow('ownership');
      await assertManagedExecutorOwnership(fixture, registryFile, a, config);
      const rotated = await provisionManagedTenant(
        a.teamId,
        {
          rotate: true,
          expectedGeneration: 1,
          reason: 'Routine credential rotation',
        },
        effects,
      );
      expect(rotated.active!.generation).toBe(2);
      expect(rotated.retired[0].revoked).toBe(true);
      expect(
        (
          await provisionManagedTenant(
            a.teamId,
            {
              rotate: true,
              expectedGeneration: 1,
              reason: 'Routine credential rotation',
            },
            effects,
          )
        ).active,
      ).toEqual(rotated.active);
      const currentReader = createNativeClient({
        url: config.host,
        ...rotated.active!.reader,
        log: { level: 127 },
      });
      const currentWriter = createNativeClient({
        url: config.host,
        ...rotated.active!.writer,
        log: { level: 127 },
      });
      clients.push(currentReader, currentWriter);
      for (const principal of [a.active!.reader, a.active!.writer]) {
        const retired = createNativeClient({
          url: config.host,
          ...principal,
          log: { level: 127 },
        });
        clients.push(retired);
        await expect(retired.query({ query: 'SELECT 1' })).rejects.toThrow(
          /Authentication failed|not allowed|WRONG_PASSWORD|AUTHENTICATION_FAILED/i,
        );
      }
      for (const table of tables) {
        expect(
          Number(
            (
              await (
                await currentReader.query({
                  query: `SELECT count() AS count FROM ${a.database}.${table}`,
                  format: 'JSONEachRow',
                })
              ).json<{ count: string | number }>()
            )[0].count,
          ),
        ).toBe(1);
        await expect(
          currentReader.query({
            query: `SELECT * FROM ${b.database}.${table}`,
          }),
        ).rejects.toThrow(/Not enough privileges|ACCESS_DENIED/);
        await currentWriter.command({
          query: `INSERT INTO ${a.database}.${table} (${table.startsWith('otel_metrics') ? 'TimeUnix' : 'Timestamp'}) VALUES ('2020-01-01 00:00:00')`,
        });
      }
      for (const query of [
        `SELECT * FROM ${a.database}.otel_logs UNION ALL SELECT * FROM ${b.database}.otel_logs`,
        `SELECT * FROM ${a.database}.otel_logs a JOIN ${b.database}.otel_logs b ON a.Timestamp=b.Timestamp`,
        `SELECT * FROM (SELECT * FROM ${b.database}.otel_logs)`,
        'SELECT * FROM system.query_log',
        "SELECT * FROM url('http://127.0.0.1:8123', 'JSONEachRow', 'value String')",
        "SELECT * FROM remote('127.0.0.1', 'system', 'one')",
        "SELECT * FROM file('clicksec-managed-proof.tsv', 'TSV', 'value String')",
      ])
        await expect(currentReader.query({ query })).rejects.toThrow(
          /Not enough privileges|ACCESS_DENIED/,
        );
      await expect(
        currentWriter.command({
          query: `ALTER TABLE ${a.database}.otel_logs MODIFY TTL Timestamp + INTERVAL 1 DAY`,
        }),
      ).rejects.toThrow(/Not enough privileges|ACCESS_DENIED/);
    } finally {
      await Promise.all(clients.map(client => client.close()));
      await admin.close();
      await fixture.close();
    }
  });
});
