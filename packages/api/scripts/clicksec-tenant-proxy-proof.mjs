import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { proveSessionCookieIsolation } from './clicksec-proxy-cookie-fixture.mjs';
import { runMigrationDryRun } from './clicksec-tenant-migration-fixture.mjs';
import {
  assertDenied,
  assertPrivilegeDenied,
  clickHouseCode,
  runNegativeProbes,
} from './clicksec-tenant-negative-probes.mjs';

const chUrl = process.env.CLICKSEC_TENANT_BOUNDARY_URL;
const apiUrl = process.env.CLICKSEC_TENANT_PROOF_API_URL;
const mongoUri = process.env.CLICKSEC_TENANT_PROOF_MONGO_URI;
if (process.env.CLICKSEC_TENANT_PROOF_ISOLATED !== '1') {
  throw new Error(
    'Set CLICKSEC_TENANT_PROOF_ISOLATED=1 for a disposable fixture',
  );
}
for (const endpoint of [chUrl, apiUrl]) {
  if (
    !endpoint ||
    !['localhost', '127.0.0.1'].includes(new URL(endpoint).hostname)
  ) {
    throw new Error('Both fixture endpoints must be explicit loopback URLs');
  }
}
if (!mongoUri) throw new Error('Set CLICKSEC_TENANT_PROOF_MONGO_URI');
const parsedMongo = new URL(mongoUri);
if (
  !['localhost', '127.0.0.1'].includes(parsedMongo.hostname) ||
  parsedMongo.pathname !== '/hyperdx-test'
) {
  throw new Error('Proof requires loopback Mongo and /hyperdx-test');
}

const suffix = `${process.pid}_${Date.now()}`;
const databases = [`clicksec_p3_a_${suffix}`, `clicksec_p3_b_${suffix}`];
const users = [`clicksec_p3_a_${suffix}`, `clicksec_p3_b_${suffix}`];
const passwords = [
  randomBytes(16).toString('hex'),
  randomBytes(16).toString('hex'),
];
const tables = ['otel_logs', 'otel_traces', 'otel_metrics_gauge'];
const tenants = [
  {
    database: databases[0],
    user: users[0],
    password: passwords[0],
    owner: 0,
    foreignClaim: 1,
  },
  {
    database: databases[1],
    user: users[1],
    password: passwords[1],
    owner: 1,
    foreignClaim: 0,
  },
];
const { fetch } = globalThis;

async function postSql(sql, username = 'default', password = '') {
  const response = await fetch(chUrl, {
    method: 'POST',
    headers: {
      'X-ClickHouse-User': username,
      'X-ClickHouse-Key': password,
    },
    body: sql,
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, body: await response.text() };
}

async function mustSql(sql) {
  const result = await postSql(sql);
  assert.equal(result.status, 200, `${sql}: ${result.body}`);
  return result.body;
}

async function api(
  path,
  { method = 'GET', cookie, json, body, headers = {} } = {},
) {
  const response = await fetch(new URL(path, apiUrl), {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(json ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: json ? JSON.stringify(json) : body,
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  return {
    status: response.status,
    body: await response.text(),
    cookie: response.headers.getSetCookie()[0]?.split(';')[0],
    setCookies: response.headers.getSetCookie(),
  };
}

let created = false;
let proofError;
const cleanupErrors = [];
try {
  for (const tenant of tenants) {
    await mustSql(`CREATE DATABASE ${tenant.database}`);
    created = true;
    await mustSql(
      `CREATE USER ${tenant.user} IDENTIFIED WITH plaintext_password BY '${tenant.password}'`,
    );
    for (const table of tables) {
      await mustSql(
        `CREATE TABLE ${tenant.database}.${table} (` +
          'Marker String, TeamClaim String) ENGINE = MergeTree ORDER BY Marker',
      );
      await mustSql(
        `INSERT INTO ${tenant.database}.${table} VALUES ` +
          `('owner-${tenant.owner}', '${tenant.owner}'), ` +
          `('forged-${tenant.owner}', '${tenant.foreignClaim}'), ` +
          `('unmarked-${tenant.owner}', '')`,
      );
    }
    await mustSql(`GRANT SELECT ON ${tenant.database}.* TO ${tenant.user}`);
  }

  const credentials = {
    email: `clicksecproof${suffix.replaceAll('_', '')}@example.com`,
    password: 'ClicksecTest2#Only',
  };
  const registration = await api('/register/password', {
    method: 'POST',
    json: { ...credentials, confirmPassword: credentials.password },
  });
  assert.equal(registration.status, 200, registration.body);
  const login = await api('/login/password', {
    method: 'POST',
    cookie: registration.cookie,
    json: credentials,
  });
  assert.equal(login.status, 303, login.body);
  const cookie = login.cookie ?? registration.cookie;
  assert.ok(cookie, 'Authenticated session cookie missing');

  async function createConnection(name, username, password, host = chUrl) {
    const result = await api('/connections', {
      method: 'POST',
      cookie,
      json: { name, host, username, password },
    });
    assert.equal(result.status, 200, result.body);
    return JSON.parse(result.body).id;
  }
  const restrictedConnection = await createConnection(
    'Restricted fixture reader',
    users[0],
    passwords[0],
  );
  const blankPasswordConnection = await createConnection(
    'Blank-password key injection control',
    users[0],
    '',
  );
  const sharedConnection = await createConnection(
    'Shared fixture control',
    'api',
    'api',
  );
  const implicitDefaultConnection = await createConnection('Default', '', '');
  const proxy = (
    connectionId,
    sql,
    headers = {},
    path = '/clickhouse-proxy/',
  ) =>
    api(path, {
      method: 'POST',
      cookie,
      body: sql,
      headers: {
        'Content-Type': 'text/plain',
        'x-hyperdx-connection-id': connectionId,
        ...headers,
      },
    });

  for (const table of tables) {
    const own = await proxy(
      restrictedConnection,
      `SELECT Marker FROM ${databases[0]}.${table} ORDER BY Marker`,
    );
    assert.equal(own.status, 200, own.body);
    assert.deepEqual(own.body.trim().split('\n'), [
      'forged-0',
      'owner-0',
      'unmarked-0',
    ]);
    assertPrivilegeDenied(
      await proxy(
        restrictedConnection,
        `SELECT Marker FROM ${databases[1]}.${table}`,
      ),
      'owner-1',
    );
  }
  console.log(
    'restricted proxy: logs/traces/metrics own 3/3, foreign denied 3/3',
  );

  await proveSessionCookieIsolation({ createConnection, proxy });
  const afterCapture = await proxy(
    restrictedConnection,
    `SELECT Marker FROM ${databases[0]}.otel_logs WHERE Marker = 'owner-0'`,
  );
  assert.equal(afterCapture.status, 200, afterCapture.body);
  assert.equal(afterCapture.body.trim(), 'owner-0');
  console.log(
    'authenticated proxy: session still selects restricted Connection',
  );

  // A fresh ClickHouse fixture creates query_log lazily. Flush once through
  // the fixture administrator so the later privilege probe tests an existing
  // table instead of receiving UNKNOWN_TABLE.
  await mustSql('SYSTEM FLUSH LOGS');
  await runNegativeProbes({
    proxy,
    restrictedConnection,
    blankPasswordConnection,
    validPassword: passwords[0],
    own: databases[0],
    foreign: databases[1],
  });

  // Known-vulnerable controls: invert these assertions only after managed
  // Connections prevent broad credentials and implicit default access.
  const exposure = await proxy(
    sharedConnection,
    `SELECT Marker FROM ${databases[1]}.otel_logs ORDER BY Marker`,
  );
  assert.equal(exposure.status, 200, exposure.body);
  assert.ok(exposure.body.includes('owner-1'));
  console.log(
    'shared credential control: authenticated team A reads team B rows',
  );
  const implicitExposure = await proxy(
    implicitDefaultConnection,
    `SELECT Marker FROM ${databases[1]}.otel_logs ORDER BY Marker`,
  );
  assert.equal(implicitExposure.status, 200, implicitExposure.body);
  assert.ok(implicitExposure.body.includes('owner-1'));
  console.log('empty-username Connection control: default reads team B');

  const rotated = randomBytes(16).toString('hex');
  await mustSql(
    `ALTER USER ${users[0]} IDENTIFIED WITH plaintext_password BY '${rotated}'`,
  );
  const oldPassword = await proxy(
    restrictedConnection,
    `SELECT Marker FROM ${databases[0]}.otel_logs`,
  );
  assertDenied(oldPassword, 'owner-0');
  assert.equal(clickHouseCode(oldPassword), 516, oldPassword.body);
  await mustSql(
    `ALTER USER ${users[0]} IDENTIFIED WITH plaintext_password BY '${passwords[0]}'`,
  );
  const restored = await proxy(
    restrictedConnection,
    `SELECT Marker FROM ${databases[0]}.otel_logs`,
  );
  assert.equal(restored.status, 200, restored.body);
  assert.ok(restored.body.includes('owner-0'));
  console.log(
    'restricted proxy: old password refused, restored password recovered',
  );

  await runMigrationDryRun({
    mustSql,
    api,
    cookie,
    databases,
    restrictedConnection,
    sharedConnection,
    registrationEmail: credentials.email,
    mongoUri,
  });
} catch (error) {
  proofError = error;
} finally {
  if (created) {
    for (const user of users) {
      try {
        await mustSql(`DROP USER IF EXISTS ${user}`);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    for (const database of databases) {
      try {
        await mustSql(`DROP DATABASE IF EXISTS ${database} SYNC`);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }
}
if (cleanupErrors.length && proofError) {
  console.error('Proof failed; fixture cleanup also failed', cleanupErrors);
}
if (proofError) throw proofError;
if (cleanupErrors.length) {
  throw new AggregateError(cleanupErrors, 'Fixture cleanup failed');
}
