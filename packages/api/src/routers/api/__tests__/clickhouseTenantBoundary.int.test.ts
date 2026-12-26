import { randomBytes } from 'node:crypto';
import http from 'node:http';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import { requireScratchClickHouseUrl } from '@/testSupport/scratchDatabases';

const url = requireScratchClickHouseUrl(
  'CLICKSEC_TENANT_BOUNDARY_URL',
  'CLICKSEC_TENANT_PROOF_ISOLATED',
);

// This proves an isolated ClickHouse grant set, not the product's currently
// shared credential or authenticated proxy. The real proxy has a standalone
// source-bound proof because Jest globally mocks http-proxy-middleware v4.
describe('physical ClickHouse tenant grant candidate', () => {
  jest.setTimeout(60_000);
  const suffix = `${process.pid}_${Date.now()}`;
  const databases = [`clicksec_p3_a_${suffix}`, `clicksec_p3_b_${suffix}`];
  const users = [`clicksec_p3_a_${suffix}`, `clicksec_p3_b_${suffix}`];
  const passwords = [
    randomBytes(16).toString('hex'),
    randomBytes(16).toString('hex'),
  ];
  const tables = ['otel_logs', 'otel_traces', 'otel_metrics_gauge'];
  let admin: ReturnType<typeof createNativeClient>;
  const tenants = [
    {
      database: databases[0],
      foreignDatabase: databases[1],
      user: users[0],
      password: passwords[0],
      owner: 0,
      foreignClaim: 1,
    },
    {
      database: databases[1],
      foreignDatabase: databases[0],
      user: users[1],
      password: passwords[1],
      owner: 1,
      foreignClaim: 0,
    },
  ];

  const rawQuery = (username: string, password: string, sql: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = http.request(
        url,
        {
          method: 'POST',
          headers: {
            'X-ClickHouse-User': username,
            'X-ClickHouse-Key': password,
          },
        },
        response => {
          const chunks: Buffer[] = [];
          response.on('data', chunk => chunks.push(Buffer.from(chunk)));
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
          response.on('error', reject);
        },
      );
      request.on('error', reject);
      request.end(sql);
    });

  beforeAll(async () => {
    admin = createNativeClient({ url, username: 'default' });
    for (const tenant of tenants) {
      await admin.command({ query: `CREATE DATABASE ${tenant.database}` });
      await admin.command({
        query: `CREATE USER ${tenant.user} IDENTIFIED WITH plaintext_password BY '${tenant.password}'`,
      });
      for (const table of tables) {
        await admin.command({
          query: `CREATE TABLE ${tenant.database}.${table} (
            Marker String, TeamClaim String
          ) ENGINE = MergeTree ORDER BY Marker`,
        });
        await admin.insert({
          table: `${tenant.database}.${table}`,
          format: 'JSONEachRow',
          values: [
            {
              Marker: `owner-${tenant.owner}`,
              TeamClaim: String(tenant.owner),
            },
            {
              Marker: `forged-${tenant.owner}`,
              TeamClaim: String(tenant.foreignClaim),
            },
            { Marker: `unmarked-${tenant.owner}`, TeamClaim: '' },
          ],
        });
      }
      await admin.command({
        query: `GRANT SELECT ON ${tenant.database}.* TO ${tenant.user}`,
      });
    }
  });

  afterAll(async () => {
    for (const user of users) {
      await admin.command({ query: `DROP USER IF EXISTS ${user}` });
    }
    for (const database of databases) {
      await admin.command({
        query: `DROP DATABASE IF EXISTS ${database} SYNC`,
      });
    }
    await admin.close();
  });

  it('sees only its database even when stored markers are forged or absent', async () => {
    for (const table of tables) {
      for (const tenant of tenants) {
        const own = await rawQuery(
          tenant.user,
          tenant.password,
          `SELECT Marker FROM ${tenant.database}.${table} ORDER BY Marker`,
        );
        expect(own.status).toBe(200);
        expect(own.body.trim().split('\n')).toEqual([
          `forged-${tenant.owner}`,
          `owner-${tenant.owner}`,
          `unmarked-${tenant.owner}`,
        ]);

        const foreign = await rawQuery(
          tenant.user,
          tenant.password,
          `SELECT Marker FROM ${tenant.foreignDatabase}.${table}`,
        );
        expect(foreign.status).toBeGreaterThanOrEqual(400);
        expect(foreign.body).toMatch(/Code: 497\b/);
        expect(foreign.body).not.toContain(`owner-${tenant.foreignClaim}\n`);
      }
    }
  });

  it('denies cross-database SQL and privileged surfaces', async () => {
    for (const tenant of tenants) {
      const own = tenant.database;
      const foreign = tenant.foreignDatabase;
      for (const sql of [
        `SELECT Marker FROM ${foreign}.otel_logs`,
        `SELECT Marker FROM ${own}.otel_logs UNION ALL SELECT Marker FROM ${foreign}.otel_logs`,
        `SELECT Marker FROM ${own}.otel_logs WHERE Marker IN (SELECT Marker FROM ${foreign}.otel_logs)`,
        `SELECT a.Marker FROM ${own}.otel_logs a JOIN ${foreign}.otel_logs b ON a.Marker = b.Marker`,
        `INSERT INTO ${own}.otel_logs (Marker, TeamClaim) VALUES ('bad', 'bad')`,
        "SELECT * FROM url('http://127.0.0.1:1/', 'LineAsString') LIMIT 1",
        "SELECT * FROM remote('127.0.0.1:9000', 'default', 'system', 'one') LIMIT 1",
      ]) {
        const result = await rawQuery(tenant.user, tenant.password, sql);
        expect(result.status).toBeGreaterThanOrEqual(400);
        expect(result.body).toMatch(/Code: 497\b/);
      }
      const databasesResult = await rawQuery(
        tenant.user,
        tenant.password,
        'SHOW DATABASES',
      );
      expect(databasesResult.status).toBe(200);
      expect(databasesResult.body).toContain(own);
      expect(databasesResult.body).not.toContain(foreign);

      // This error is ClickHouse's user-files path confinement, not evidence
      // that a readable file inside that directory would be denied by grants.
      const outsideFile = await rawQuery(
        tenant.user,
        tenant.password,
        "SELECT * FROM file('/etc/hosts', 'LineAsString') LIMIT 1",
      );
      expect(outsideFile.status).toBeGreaterThanOrEqual(400);
      expect(outsideFile.body).toMatch(/Code: 291\b/);
    }
  });
});
