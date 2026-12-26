import assert from 'node:assert/strict';

export function clickHouseCode(result) {
  return Number(/Code: (\d+)/.exec(result.body)?.[1] ?? NaN);
}

export function assertDenied(result, forbiddenMarker) {
  assert.ok(
    result.status >= 400,
    `Unexpected HTTP ${result.status}: ${result.body}`,
  );
  assert.ok(!result.body.includes(forbiddenMarker), 'Foreign marker leaked');
}

export function assertPrivilegeDenied(result, forbiddenMarker) {
  assertDenied(result, forbiddenMarker);
  assert.equal(clickHouseCode(result), 497, result.body);
}

export async function runNegativeProbes({
  proxy,
  restrictedConnection,
  blankPasswordConnection,
  validPassword,
  own,
  foreign,
}) {
  for (const sql of [
    `SELECT Marker FROM ${foreign}.otel_logs`,
    `SELECT Marker FROM ${own}.otel_logs UNION ALL SELECT Marker FROM ${foreign}.otel_logs`,
    `SELECT Marker FROM ${own}.otel_logs WHERE Marker IN (SELECT Marker FROM ${foreign}.otel_logs)`,
    `SELECT a.Marker FROM ${own}.otel_logs a JOIN ${foreign}.otel_logs b ON a.Marker = b.Marker`,
    `INSERT INTO ${own}.otel_logs VALUES ('bad', 'bad')`,
    "SELECT * FROM url('http://127.0.0.1:1/', 'LineAsString') LIMIT 1",
    "SELECT * FROM remote('127.0.0.1:9000', 'default', 'system', 'one') LIMIT 1",
  ]) {
    assertPrivilegeDenied(await proxy(restrictedConnection, sql), 'owner-1');
  }

  const databases = await proxy(restrictedConnection, 'SHOW DATABASES');
  assert.equal(databases.status, 200, databases.body);
  assert.ok(databases.body.includes(own), 'Own database missing from SHOW');
  assert.ok(!databases.body.includes(foreign), 'Foreign database name leaked');

  // Both pinned versions must refuse the query log by privilege, not merely
  // because a table is absent.
  const queryLog = await proxy(
    restrictedConnection,
    'SELECT * FROM system.query_log LIMIT 1',
  );
  assertPrivilegeDenied(queryLog, 'owner-1');

  // /etc/hosts is outside ClickHouse user_files. Code 291 is path confinement,
  // and says nothing about a file inside that directory.
  const file = await proxy(
    restrictedConnection,
    "SELECT * FROM file('/etc/hosts', 'LineAsString') LIMIT 1",
  );
  assertDenied(file, 'owner-1');
  assert.equal(clickHouseCode(file), 291, file.body);

  const headerSpoof = await proxy(
    restrictedConnection,
    `SELECT Marker FROM ${foreign}.otel_logs`,
    { 'X-ClickHouse-User': 'default', 'X-ClickHouse-Key': '' },
  );
  assertPrivilegeDenied(headerSpoof, 'owner-1');
  const basicSpoof = await proxy(
    restrictedConnection,
    `SELECT Marker FROM ${foreign}.otel_logs`,
    { Authorization: 'Basic ZGVmYXVsdDo=' },
  );
  assertPrivilegeDenied(basicSpoof, 'owner-1');
  const injectedKey = await proxy(
    blankPasswordConnection,
    `SELECT Marker FROM ${own}.otel_logs`,
    { 'X-ClickHouse-Key': validPassword },
  );
  assertDenied(injectedKey, 'owner-0');
  assert.equal(clickHouseCode(injectedKey), 516, injectedKey.body);
  const querySpoof = await proxy(
    restrictedConnection,
    `SELECT Marker FROM ${foreign}.otel_logs`,
    {},
    '/clickhouse-proxy/?user=default',
  );
  assertPrivilegeDenied(querySpoof, 'owner-1');
  const passwordSpoof = await proxy(
    restrictedConnection,
    `SELECT Marker FROM ${foreign}.otel_logs`,
    {},
    '/clickhouse-proxy/?password=injected',
  );
  assertPrivilegeDenied(passwordSpoof, 'owner-1');
  console.log(
    `restricted proxy: privilege errors 497 on 7/7 raw SQL probes; ` +
      `SHOW hid foreign DB; query_log code=${clickHouseCode(queryLog)}, ` +
      `file path code=291, header/Basic/query-user/query-password spoof codes=` +
      `${clickHouseCode(headerSpoof)}/${clickHouseCode(basicSpoof)}/${clickHouseCode(querySpoof)}/${clickHouseCode(passwordSpoof)}, ` +
      `injected key on blank-password Connection code=${clickHouseCode(injectedKey)}`,
  );
}
