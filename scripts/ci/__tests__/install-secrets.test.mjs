// Nobody who installs ClickSec may get a password or key that is written in the
// source code. This looks at every file that an installation uses. If it fails
// for something you added: leave the value empty in the file and let
// scripts/deploy/make_settings.py make a random one.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../../../', import.meta.url);
const read = name => readFileSync(new URL(name, root), 'utf8');

const SECRET =
  /(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|CREDENTIALS?|(?:API|ACCESS|ENCRYPTION|MASTER|PRIVATE|SECRET|SIGNING|INGESTION)_?KEY|_AUTH)(?:_SHA256)?$/i;

// Files of an installation. New files in these places are included by themselves.
const INSTALL =
  /^(?:\.env|docker-compose[^/]*\.ya?ml|docker\/.*|deploy\/.*\.(?:ya?ml|env|example)|deploy\/.*env[^/]*|packages\/[^/]+\/Dockerfile)$/;
// Started by tests or on a developer's own machine, never by an installation.
const NOT_INSTALLED = new Map([
  ['docker-compose.ci.yml', 'test databases, published on 127.0.0.1 only'],
  ['docker-compose.dev.yml', "a developer's own machine"],
  ['docker/clickhouse/test/', 'loaded by the test Compose files only'],
  ['docker/iceberg-connect/fault-hooks/', 'failure tests of the lake'],
  ['deploy/linux-agent/runtime-proof', 'proof with a made-up sender'],
]);
const isInstalled = name =>
  INSTALL.test(name) &&
  ![...NOT_INSTALLED.keys()].some(prefix => name.startsWith(prefix));

/** An example that cannot work as it stands is not a default. */
const isHarmless = value =>
  value === '' ||
  /^(?:true|false|yes|no|\/dev\/null|null|none)$/i.test(value) ||
  /^\/(?:run|etc|var)\//.test(value) || // the place of a file, not its content
  /^replace-with-/.test(value) ||
  /^[$<@]/.test(value); // filled in from somewhere else

const unquote = value =>
  value
    .trim()
    .replace(/\s+#.*$/, '')
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();

/** Everything in a text that gives a password or key a fixed value. */
export function fixedSecrets(name, text) {
  const found = [];
  const add = (setting, value) => {
    if (!isHarmless(unquote(value))) found.push(`${name}: ${setting}`);
  };
  // ${NAME:-value}, ${NAME-value}, ${NAME:=value}
  for (const [, setting, value] of text.matchAll(
    /\$\{([A-Za-z_][A-Za-z0-9_]*):?[-=]([^{}]*)\}/g,
  ))
    if (SECRET.test(setting)) add(setting, value);
  // Compose and YAML "NAME: value", shell, Dockerfile and dotenv "NAME=value"
  for (const line of text.split('\n')) {
    if (/^\s*(?:#|\/\/|--)/.test(line)) continue;
    const pair = line.match(
      /^\s*-?\s*['"]?(?:(?:export|ENV|ARG)\s+)?([A-Za-z_][A-Za-z0-9_.]*)['"]?\s*(?::\s|=)\s*(.*)$/,
    );
    if (pair && SECRET.test(pair[1])) add(pair[1], pair[2]);
  }
  // A password inside an address, such as postgresql://user:password@host
  for (const [, value] of text.matchAll(/:\/\/[^\s:/@'"]+:([^\s/@'"{}]+)@/g))
    add('password in an address', value);
  // "password":"value" inside JSON
  for (const [, value] of text.matchAll(/"password"\s*:\s*"([^"]*)"/gi))
    add('password in JSON', value);
  // ClickHouse users files
  if (name.endsWith('.xml'))
    for (const [, tag, value] of text.matchAll(
      /<(password[a-z0-9_]*)(?:\s[^>]*)?>([^<]*)<\//g,
    ))
      add(tag, value);
  return found;
}

const files = execFileSync('git', ['ls-files', '-z'], { cwd: root })
  .toString()
  .split('\0')
  .filter(Boolean);

test('no install file holds a password or key', () => {
  const installed = files.filter(isInstalled);
  for (const name of [
    '.env',
    'docker-compose.yml',
    'docker-compose.reference.yml',
    'docker/clickhouse/local/users.xml',
    'docker/hyperdx/entry.local.base.sh',
    'docker/hyperdx/Dockerfile',
  ])
    assert.ok(installed.includes(name), `${name} must be checked`);
  assert.deepEqual(
    installed.flatMap(name => fixedSecrets(name, read(name))),
    [],
  );
});

test('the check finds each way of writing one', () => {
  for (const [name, text] of [
    ['a.yml', 'RUSTFS_SECRET_KEY: ${RUSTFS_SECRET_KEY:-something}'],
    ['a.yml', '  POSTGRES_PASSWORD: something'],
    ['a.yml', '  - POSTGRES_PASSWORD=something'],
    ['a.yml', 'URL: postgresql://postgres:something@db/x'],
    ['a.yml', 'URL: postgresql://postgres:${PG_PASSWORD:-something}@db/x'],
    ['a.yml', `C: '[{"username":"default","password":"something"}]'`],
    ['a.sh', 'export EXPRESS_SESSION_SECRET="something"'],
    ['Dockerfile', 'ENV INGESTION_API_KEY=something'],
    ['users.xml', '<api><password>something</password></api>'],
  ])
    assert.equal(fixedSecrets(name, text).length, 1, text);
  for (const text of [
    'RUSTFS_SECRET_KEY: ${RUSTFS_SECRET_KEY:-}',
    'TOKEN: ${TOKEN:?set the key}',
    '<password></password>',
  ])
    assert.deepEqual(fixedSecrets('a.xml', text), [], text);
});

test('the API falls back to no fixed password or key', () => {
  const found = files
    .filter(
      name =>
        /^packages\/(?:api|app|common-utils)\/src\/.*\.tsx?$/.test(name) &&
        !/__tests__|\.test\.|testSupport|fixtures/.test(name),
    )
    .flatMap(name =>
      [
        ...read(name).matchAll(
          /env\.([A-Z0-9_]+)\s*(?:\?\?|\|\|)\s*(['"`])([^'"`]+)\2/g,
        ),
      ]
        .filter(([, setting]) => SECRET.test(setting))
        .map(([, setting]) => `${name}: ${setting}`),
    );
  assert.deepEqual(found, []);
  // The old session secret stays in config.ts so that it can be recognised.
  // A new installation does not start with it: see requireSessionSecret.
  assert.match(
    read('packages/api/src/server.ts'),
    /SESSION_SECRET_MISSING\) await requireSessionSecret\(\)/,
  );
});

test('the tests sign in to ClickHouse with the rights of an installation', () => {
  const grants = name =>
    read(name)
      .match(/<grants>.*?<\/grants>/s)[0]
      .replace(/\s+/g, ' ');
  assert.equal(
    grants('docker/clickhouse/test/api-user.xml'),
    grants('docker/clickhouse/local/users.xml'),
  );
});

test('test settings stay out of what an installation starts', () => {
  for (const name of ['docker-compose.yml', 'docker-compose.reference.yml']) {
    assert.doesNotMatch(read(name), /clickhouse\/test\/|\.env\.(?:test|dev)/);
  }
  // The databases and the storage are published on this machine only, or not at all.
  const reference = read('docker-compose.reference.yml');
  assert.match(reference, /'127\.0\.0\.1:29000:9000'/);
  assert.match(reference, /'127\.0\.0\.1:29010:9000'/);
});
