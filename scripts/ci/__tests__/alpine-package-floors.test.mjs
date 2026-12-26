import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// Alpine's stable repositories publish only the newest build of each package.
// An exact `pkg=1.2.3-r4` pin therefore stops resolving as soon as Alpine
// ships the next security rebuild, and every uncached image build fails. The
// images require patched packages through quoted minimum versions instead:
// `apk add --upgrade 'pkg>=1.2.3-r4'` installs the newest published build and
// fails the build if the repository cannot meet the floor.

// Walks the source tree rather than asking Git, so the check also runs on an
// exported source copy.
const SKIP = new Set(['.git', '.planning', '.volumes', 'node_modules']);
const findDockerfiles = (dir = '.') =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = dir === '.' ? entry.name : join(dir, entry.name);
    if (entry.isDirectory())
      return SKIP.has(entry.name) ? [] : findDockerfiles(path);
    return /dockerfile/i.test(entry.name) ? [path] : [];
  });
const dockerfiles = findDockerfiles();

// Joins continuation lines so each RUN instruction is one string.
const runInstructions = text =>
  text
    .replace(/\\\n/g, ' ')
    .split('\n')
    .filter(line => /^\s*RUN\b/.test(line));

// Returns the arguments of every `apk add` in one RUN instruction, split on
// shell separators but keeping quoted words intact.
function apkAddArguments(run) {
  const commands = [];
  for (const segment of run.split(/&&|\|\||;/)) {
    const words = segment.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
    const index = words.findIndex(
      (word, i) => word === 'add' && words[i - 1] === 'apk',
    );
    if (index !== -1) commands.push(words.slice(index + 1));
  }
  return commands;
}

// The all-in-one image adds Alpine 3.9 for its legacy MongoDB build. That
// release is end-of-life and its repository is frozen, so its exact pin
// cannot be withdrawn.
const FROZEN_REPOSITORY_PINS = new Set(['yaml-cpp=0.6.2-r2']);

const apkCommands = () =>
  dockerfiles.flatMap(path =>
    runInstructions(readFileSync(path, 'utf8')).flatMap(run =>
      apkAddArguments(run).map(args => ({ path, args })),
    ),
  );

test('the parser keeps quoted floors and splits chained commands', () => {
  assert.deepEqual(
    apkAddArguments(
      "RUN apk add --no-cache --upgrade 'musl>=1.2.5-r24' zlib && adduser -S x",
    ),
    [['--no-cache', '--upgrade', "'musl>=1.2.5-r24'", 'zlib']],
  );
  assert.deepEqual(apkAddArguments('RUN apk update; apk add a=1-r0'), [
    ['a=1-r0'],
  ]);
});

test('Dockerfiles do not pin exact builds from rolling Alpine repositories', () => {
  const commands = apkCommands();
  assert.ok(commands.length >= 6, `found ${commands.length} apk add commands`);
  for (const { path, args } of commands) {
    for (const word of args) {
      const bare = word.replace(/^['"]|['"]$/g, '');
      if (FROZEN_REPOSITORY_PINS.has(bare)) continue;
      assert.doesNotMatch(
        bare,
        /^[a-z0-9][a-z0-9._+-]*=[0-9]/,
        `${path}: exact pin ${bare} breaks when Alpine publishes a newer build; use '${bare.replace('=', '>=')}'`,
      );
    }
  }
});

// Unquoted, `musl>=1.2.5-r24` is a shell redirection: apk receives `musl`
// with no version and the build silently loses the floor.
test('every apk version floor is quoted so the shell cannot treat > as a redirect', () => {
  for (const { path, args } of apkCommands()) {
    for (const word of args) {
      if (!/[<>~]/.test(word)) continue;
      assert.match(
        word,
        /^'[a-z0-9][a-z0-9._+-]*(>=|>|~)[0-9][^']*'$/,
        `${path}: ${word} must be single-quoted`,
      );
    }
  }
});

const floorsIn = (path, needle) => {
  const run = runInstructions(readFileSync(path, 'utf8')).find(line =>
    line.includes(needle),
  );
  assert.ok(run, `${path}: no RUN instruction contains ${needle}`);
  const [args] = apkAddArguments(run);
  assert.ok(args.includes('--upgrade'), `${path}: floors need --upgrade`);
  return new Set(args.map(word => word.replace(/^'|'$/g, '')));
};

const PATCHED_FLOORS = {
  'docker/otel-collector/Dockerfile': [
    'ca-certificates>=20261020-r0',
    'busybox>=1.37.0-r34',
    'busybox-binsh>=1.37.0-r34',
    'ssl_client>=1.37.0-r34',
    'libcrypto3>=3.5.9-r0',
    'libssl3>=3.5.9-r0',
    'musl>=1.2.5-r24',
    'musl-utils>=1.2.5-r24',
    'zlib>=1.3.2-r1',
  ],
  'packages/api/Dockerfile': [
    'libcrypto3>=3.5.9-r0',
    'libssl3>=3.5.9-r0',
    'flock>=2.42.3-r1',
    'openssl>=3.5.9-r0',
    'zlib>=1.3.2-r1',
  ],
  'docker/hyperdx/Dockerfile': [
    'libcrypto3>=3.5.9-r0',
    'libssl3>=3.5.9-r0',
    'flock>=2.42.3-r1',
    'openssl>=3.5.9-r0',
    'zlib>=1.3.2-r1',
  ],
  'docker/clickhouse/Dockerfile.clicksec': [
    'libcrypto3>=3.5.9-r0',
    'libssl3>=3.5.9-r0',
    'zlib>=1.3.2-r1',
  ],
  'docker/rustfs/Dockerfile.clicksec': [
    'curl>=8.23.0-r0',
    'libcurl>=8.23.0-r0',
  ],
};

test('shipping images keep their patched-package security floors', () => {
  for (const [path, floors] of Object.entries(PATCHED_FLOORS)) {
    const installed = floorsIn(path, floors[0]);
    for (const floor of floors)
      assert.ok(installed.has(floor), `${path} is missing ${floor}`);
  }
});

// The same rule holds for Ubuntu's rolling archive. The MongoDB reference
// image upgrades OpenSSL and checks a minimum with dpkg instead of pinning an
// exact build. A build stage that first replaces its apt sources with the
// fixed-date snapshot archive (deploy/linux-agent/ubuntu-snapshot.sources) may
// pin exactly, because builds in a snapshot never disappear. The exemption
// covers only that stage, not the rest of the Dockerfile.
const SNAPSHOT_SOURCES =
  /^COPY (?:\S+\/)?ubuntu-snapshot\.sources \/etc\/apt\/sources\.list\.d\/ubuntu\.sources$/m;

// Splits a Dockerfile into build stages at each FROM line.
const stages = text => text.split(/^(?=FROM\s)/im);

// Returns the package arguments of every apt-get/apt install in one RUN
// instruction, with quotes removed.
function aptInstallArguments(run) {
  const packages = [];
  for (const segment of run.split(/&&|\|\||;/)) {
    const words = (segment.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map(word =>
      word.replace(/^['"]|['"]$/g, ''),
    );
    const tool = words.findIndex(word => /^(?:apt-get|apt)$/.test(word));
    if (tool === -1) continue;
    const install = words.indexOf('install', tool + 1);
    if (install === -1) continue;
    packages.push(
      ...words.slice(install + 1).filter(word => !word.startsWith('-')),
    );
  }
  return packages;
}

// A version pin is name[:arch]=version, where the version may be a literal
// or a build argument.
const APT_PIN = /^[a-z0-9][a-z0-9.+-]*(?::[a-z0-9-]+)?=(?:\d|\$)/;

test('the apt parser finds pins in every install form', () => {
  for (const [run, pinned] of [
    ['RUN apt-get install --yes openssl=3.0.13-0ubuntu3.16', true],
    ["RUN apt-get -y install 'openssl=3.0.13-0ubuntu3.16'", true],
    ['RUN apt update && apt install -y libssl3t64:amd64=3.0.13', true],
    ['RUN apt-get install -y "systemd=${SYSTEMD_VERSION}"', true],
    ['RUN apt-get install --yes --only-upgrade openssl libssl3t64', false],
    ['RUN DEBIAN_FRONTEND=noninteractive apt-get install -y curl', false],
  ])
    assert.equal(
      aptInstallArguments(run).some(word => APT_PIN.test(word)),
      pinned,
      run,
    );
});

test('Dockerfiles do not pin exact builds from rolling Ubuntu archives', () => {
  let snapshotStages = 0;
  for (const path of dockerfiles) {
    for (const stage of stages(readFileSync(path, 'utf8'))) {
      if (SNAPSHOT_SOURCES.test(stage)) {
        snapshotStages += 1;
        continue;
      }
      // Heredoc RUN bodies are not parsed; refuse them rather than skip them.
      assert.doesNotMatch(stage, /^\s*RUN\s+<</m, `${path}: heredoc RUN`);
      for (const run of runInstructions(stage))
        for (const word of aptInstallArguments(run))
          assert.doesNotMatch(
            word,
            APT_PIN,
            `${path}: exact apt pin ${word} breaks when Ubuntu publishes a newer build`,
          );
    }
  }
  assert.ok(snapshotStages >= 2, `found ${snapshotStages} snapshot stages`);
  assert.match(
    readFileSync('deploy/linux-agent/ubuntu-snapshot.sources', 'utf8'),
    /^URIs: https:\/\/snapshot\.ubuntu\.com\/ubuntu\/\d{8}T\d{6}Z$/m,
  );
});

test('the MongoDB reference image enforces its OpenSSL floor', () => {
  const mongo = readFileSync('docker/mongo/Dockerfile.clicksec', 'utf8');
  assert.match(mongo, /--only-upgrade\s+\\\n\s+openssl libssl3t64/);
  assert.match(mongo, /for package in openssl libssl3t64; do/);
  assert.match(
    mongo,
    /dpkg --compare-versions .* \\\n\s+ge 3\.0\.13-0ubuntu3\.16 \|\|/,
  );
  assert.match(mongo, /exit 1; \}; \\\n\s+done/);
});
