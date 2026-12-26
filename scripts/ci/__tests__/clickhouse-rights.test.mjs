import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = name =>
  readFileSync(new URL(`../../../${name}`, import.meta.url), 'utf8');
const users = read('docker/clickhouse/local/users.xml');
const compose = read('docker-compose.yml');
const service = name =>
  compose.split(new RegExp(`^  ${name}:\\n`, 'm'))[1].split(/^ {0,2}\S/m)[0];

// The names of ClickHouse for everything it can read outside its own tables,
// and for rights that would let a user take them back.
const OUTSIDE =
  /\b(ALL|SOURCES|READ|WRITE|FILE|URL|REMOTE|CLUSTER|MONGO|REDIS|MYSQL|POSTGRES|SQLITE|ODBC|JDBC|HDFS|S3|HIVE|AZURE|KAFKA|NATS|RABBITMQ|YTSAURUS|ARROW FLIGHT|CREATE (USER|ROLE|FUNCTION|DICTIONARY|NAMED COLLECTION)|ACCESS MANAGEMENT|NAMED COLLECTION|GRANT OPTION)\b/;

test('every ClickHouse user of the install has a list of rights without outside sources', () => {
  const list = users.split('<users>')[1].split('</users>')[0];
  const names = [...list.matchAll(/^ {8}<(\w+)>$/gm)].map(match => match[1]);
  assert.ok(names.includes('default'));
  for (const name of names) {
    const user = list.split(`<${name}>`)[1].split(`</${name}>`)[0];
    const grants = [...user.matchAll(/<query>(.*?)<\/query>/gs)];
    assert.ok(grants.length, `${name} has no list, so it could do everything`);
    for (const [, grant] of grants) assert.doesNotMatch(grant, OUTSIDE, name);
    assert.doesNotMatch(user, /<access_management>/, name);
  }
});

test('the ClickHouse image keeps that list', () => {
  // With a password or access management the image writes its own user default.
  assert.match(service('ch-server'), /CLICKHOUSE_SKIP_USER_SETUP: 1/);
  assert.doesNotMatch(compose, /CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT/);
});

test('a password for the user default goes on working', () => {
  // The image no longer sets it, so users.xml has to. Without the variable in
  // docker-compose.yml, a password from a file would not reach ClickHouse.
  assert.match(users, /<default>[^/]*<password from_env="CLICKHOUSE_PASSWORD"/);
  assert.match(service('ch-server'), /^ {6}CLICKHOUSE_PASSWORD: /m);
});

test('only the app shares a network with MongoDB', () => {
  const networks = name =>
    [
      ...service(name)
        .split('    networks:\n')[1]
        .matchAll(/^ {6}- (\w+)$/gm),
    ].map(match => match[1]);
  assert.deepEqual(networks('db'), ['app_database']);
  assert.ok(networks('app').includes('app_database'));
  for (const name of ['ch-server', 'otel-collector'])
    assert.ok(!networks(name).includes('app_database'), name);
});

test('the lake user reads only the object storage, and only with a password', () => {
  const lake = read('docker/clickhouse/local/lake-user.xml');
  const grants = [...lake.matchAll(/<query>(.*?)<\/query>/gs)].map(m => m[1]);
  assert.deepEqual(
    grants.filter(grant => OUTSIDE.test(grant)),
    [
      "GRANT READ ON S3('http://rustfs:9000/.*')",
      "GRANT READ ON URL('http://rustfs:9000/.*')",
    ],
  );
  // Without this ClickHouse gives both rights for every address.
  assert.match(
    read('docker/clickhouse/local/config.xml'),
    /<enable_read_write_grants>true<\/enable_read_write_grants>/,
  );
  const reference = read('docker-compose.reference.yml');
  assert.match(
    reference,
    /CLICKSEC_LAKE_ALLOWED_FROM: \$\{CLICKSEC_LAKE_CLICKHOUSE_PASSWORD:\+::\/0\}/,
  );
  assert.doesNotMatch(reference, /CLICKSEC_LAKE_CLICKHOUSE_PASSWORD:-[^}]/);
  // It is not among the connections that a person can choose.
  assert.doesNotMatch(compose, /"username":"lake"/);
});
