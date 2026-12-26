import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const composeFiles = [
  '-f',
  'docker-compose.yml',
  '-f',
  'docker-compose.reference.yml',
];

const renderReferenceCompose = ingestionHostIp => {
  const result = spawnSync(
    'docker',
    ['compose', ...composeFiles, 'config', '--format', 'json'],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        ...(ingestionHostIp == null
          ? { CLICKSEC_INGEST_HOST_IP: '' }
          : { CLICKSEC_INGEST_HOST_IP: ingestionHostIp }),
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

const publishedPort = (compose, target) =>
  compose.services['otel-collector'].ports.find(port => port.target === target);

const renderDocumentedJournaldCompose = ({
  operatorImage,
  releaseImage,
}) => {
  const temp = mkdtempSync(path.join(tmpdir(), 'clicksec-journald-lock-'));
  const releaseBundle = path.join(temp, 'release');
  const operatorEnvironment = [
    ...(operatorImage === undefined
      ? []
      : [`CLICKSEC_JOURNALD_IMAGE=${operatorImage}`]),
    'CLICKSEC_ENVIRONMENT=production',
    'CLICKSEC_HOST_NAME=linux-fixture',
    'CLICKSEC_INGESTION_TOKEN=test-only-token',
    'CLICKSEC_JOURNAL_PATH=/var/log/journal',
    'CLICKSEC_JOURNAL_UNITS=ssh.service,sshd.service',
    'CLICKSEC_OTLP_ENDPOINT=https://clicksec.example.test:4318',
    '',
  ].join('\n');
  const releaseEnvironment =
    releaseImage === undefined
      ? ''
      : `CLICKSEC_JOURNALD_IMAGE=${releaseImage}\n`;
  try {
    mkdirSync(releaseBundle);
    writeFileSync(path.join(temp, '.env'), operatorEnvironment);
    writeFileSync(
      path.join(releaseBundle, 'release.env'),
      releaseEnvironment,
    );
    const command =
      'env -u CLICKSEC_JOURNALD_IMAGE docker compose --env-file .env ' +
      '--env-file "$release_bundle/release.env" -f ' +
      path.resolve('deploy/linux-agent/docker-compose.journald.yml');
    const result = spawnSync(
      'sh',
      ['-c', `${command} config --format json`],
      {
        cwd: temp,
        encoding: 'utf8',
        env: {
          ...process.env,
          CLICKSEC_JOURNALD_IMAGE: 'attacker.example/shell:latest',
          release_bundle: releaseBundle,
        },
      },
    );
    return { command, result };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

const runJournaldLauncher = ({
  expectedDigest,
  loaderStatus = 0,
  operatorImage,
  releaseImage,
  tamperChecksums = false,
} = {}) => {
  const temp = mkdtempSync(path.join(tmpdir(), 'clicksec-journald-start-'));
  const releaseBundle = path.join(temp, 'release');
  const fakeBin = path.join(temp, 'bin');
  const calls = path.join(temp, 'calls.log');
  const operatorEnvironment = [
    ...(operatorImage === undefined
      ? []
      : [`CLICKSEC_JOURNALD_IMAGE=${operatorImage}`]),
    'CLICKSEC_ENVIRONMENT=production',
    'CLICKSEC_HOST_NAME=linux-fixture',
    'CLICKSEC_INGESTION_TOKEN=test-only-token',
    'CLICKSEC_JOURNAL_PATH=/var/log/journal',
    'CLICKSEC_JOURNAL_UNITS=ssh.service,sshd.service',
    'CLICKSEC_OTLP_ENDPOINT=https://clicksec.example.test:4318',
    '',
  ].join('\n');
  const releaseEnvironment =
    releaseImage === undefined
      ? 'CLICKSEC_REFERENCE_GATEWAY_IMAGE=irrelevant\n'
      : `CLICKSEC_JOURNALD_IMAGE=${releaseImage}\n`;

  try {
    mkdirSync(releaseBundle);
    mkdirSync(fakeBin);
    writeFileSync(path.join(temp, '.env'), operatorEnvironment);
    writeFileSync(path.join(releaseBundle, 'release.env'), releaseEnvironment);
    writeFileSync(
      path.join(releaseBundle, 'release_bundle.py'),
      '# test fixture; the fake python3 records invocation\n',
    );
    const checksums = ['release.env', 'release_bundle.py']
      .map(filename => {
        const bytes = readFileSync(path.join(releaseBundle, filename));
        return `${createHash('sha256').update(bytes).digest('hex')}  ${filename}`;
      })
      .join('\n') + '\n';
    writeFileSync(path.join(releaseBundle, 'SHA256SUMS'), checksums);
    const authenticatedDigest = createHash('sha256')
      .update(checksums)
      .digest('hex');
    if (tamperChecksums) {
      writeFileSync(
        path.join(releaseBundle, 'SHA256SUMS'),
        checksums + '# authenticated checksum file was altered\n',
      );
    }

    writeFileSync(
      path.join(fakeBin, 'sha256sum'),
      [
        '#!/bin/sh',
        'printf "sha256sum:%s\\n" "$*" >> "$CLICKSEC_TEST_CALLS"',
        'exec /usr/bin/sha256sum "$@"',
        '',
      ].join('\n'),
    );
    writeFileSync(
      path.join(fakeBin, 'python3'),
      [
        '#!/bin/sh',
        'printf "loader:%s\\n" "$*" >> "$CLICKSEC_TEST_CALLS"',
        'exit "${CLICKSEC_TEST_LOADER_STATUS:-0}"',
        '',
      ].join('\n'),
    );
    writeFileSync(
      path.join(fakeBin, 'docker'),
      [
        '#!/bin/sh',
        'printf "docker:%s:inherited=%s\\n" "$*" "${CLICKSEC_JOURNALD_IMAGE-unset}" >> "$CLICKSEC_TEST_CALLS"',
        'case " $* " in',
        '  *" config --quiet "*)',
        '    image=$(sed -n "s/^CLICKSEC_JOURNALD_IMAGE=//p" "$CLICKSEC_TEST_RELEASE_ENV")',
        '    [ -n "$image" ] || exit 51',
        '    printf "config-image:%s\\n" "$image" >> "$CLICKSEC_TEST_CALLS"',
        '    ;;',
        '  *" up -d "*)',
        '    image=$(sed -n "s/^CLICKSEC_JOURNALD_IMAGE=//p" "$CLICKSEC_TEST_RELEASE_ENV")',
        '    [ -n "$image" ] || exit 52',
        '    printf "up-image:%s\\n" "$image" >> "$CLICKSEC_TEST_CALLS"',
        '    ;;',
        'esac',
        '',
      ].join('\n'),
    );
    for (const executable of ['sha256sum', 'python3', 'docker']) {
      chmodSync(path.join(fakeBin, executable), 0o755);
    }

    const result = spawnSync(
      'bash',
      [
        path.resolve('deploy/linux-agent/start-journald.sh'),
        releaseBundle,
        expectedDigest ?? authenticatedDigest,
      ],
      {
        cwd: temp,
        encoding: 'utf8',
        env: {
          ...process.env,
          CLICKSEC_JOURNALD_IMAGE: 'attacker.example/shell:latest',
          CLICKSEC_TEST_CALLS: calls,
          CLICKSEC_TEST_LOADER_STATUS: String(loaderStatus),
          CLICKSEC_TEST_RELEASE_ENV: path.join(releaseBundle, 'release.env'),
          PATH: `${fakeBin}:${process.env.PATH}`,
        },
      },
    );
    return {
      calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '',
      result,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

test('gateway ingestion defaults to loopback and binds only the selected interface', () => {
  const local = renderReferenceCompose();
  const lan = renderReferenceCompose('192.0.2.10');

  for (const target of [4317, 4318]) {
    assert.equal(publishedPort(local, target)?.host_ip, '127.0.0.1');
    assert.equal(publishedPort(lan, target)?.host_ip, '192.0.2.10');
  }
  assert.equal(publishedPort(lan, 13133)?.host_ip, '127.0.0.1');
  assert.equal(
    local.services['otel-collector'].environment.CLICKSEC_INGEST_HOST_IP,
    '127.0.0.1',
  );
  assert.equal(
    lan.services['otel-collector'].environment.CLICKSEC_INGEST_HOST_IP,
    '192.0.2.10',
  );
});

test('gateway startup guard rejects wildcard ingestion binds before migration', () => {
  const guardPath = 'docker/otel-collector/validate-ingest-bind.sh';
  assert.equal(existsSync(guardPath), true, `${guardPath} is missing`);

  for (const address of [
    '',
    '0.0.0.0',
    '::',
    '[::]',
    '0:0:0:0:0:0:0:0',
    '[0:0:0:0:0:0:0:0]',
    '::ffff:0.0.0.0',
    '[::ffff:0.0.0.0]',
    '::0.0.0.0',
    '[::0.0.0.0]',
    '0:0:0:0:0:0:0.0.0.0',
    '[0:0:0:0:0:0:0.0.0.0]',
    '::ffff:0:0',
    '[::ffff:0000:0000]',
    '0:0:0:0:0:ffff:0:0',
    '[0000:0000:0000:0000:0000:ffff:0000:0000]',
    '0:0:0:0:0:ffff::',
    '[0:0:0:0:0:ffff::]',
    '0:0:0:0:0:ffff:0::',
    '[0:0:0:0:0:ffff:0::]',
    '0:0:0:0::ffff:0:0',
    'not-an-ip',
    'dead.beef',
    '1',
    '01',
    '127.1',
    '127.0.1',
    '2130706433',
    '0177.0.0.1',
    '127.000.000.001',
    '0x7f000001',
    '[127.0.0.1',
    '127.0.0.1]',
    '[::1',
    '::1]',
    '127.0.0.1 extra',
    '1.2.3.999',
  ]) {
    const result = spawnSync('sh', [guardPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { CLICKSEC_INGEST_HOST_IP: address },
    });
    assert.notEqual(result.status, 0, `${address || '<empty>'} was accepted`);
  }

  for (const address of [
    '127.0.0.1',
    '192.0.2.10',
    '100.64.0.10',
    '[fd7a:115c:a1e0::10]',
    '::ffff:127.0.0.1',
    '[::ffff:127.0.0.1]',
    '0:0:0:0:0:ffff:7f00:1',
    '::ffff:0:0:1',
    '::ffff:0:0:0',
  ]) {
    const result = spawnSync('sh', [guardPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { CLICKSEC_INGEST_HOST_IP: address },
    });
    assert.equal(result.status, 0, `${address}: ${result.stderr}`);
  }

  const entrypoint = readFileSync(
    'docker/otel-collector/entrypoint.sh',
    'utf8',
  );
  const guard = entrypoint.indexOf('/validate-ingest-bind.sh');
  const migration = entrypoint.indexOf('migrate /etc/otel/schema/seed');
  assert.ok(guard >= 0, 'entrypoint does not execute the ingestion bind guard');
  assert.ok(guard < migration, 'ingestion bind guard runs after migration');
});

test('Linux agent bundle requires an endpoint and ingestion credential', () => {
  const composePath = 'deploy/linux-agent/docker-compose.yml';
  assert.equal(existsSync(composePath), true, `${composePath} is missing`);

  for (const [missing, supplied] of [
    [
      'CLICKSEC_INGESTION_TOKEN',
      { CLICKSEC_OTLP_ENDPOINT: 'https://clicksec.example.test:4318' },
    ],
    ['CLICKSEC_OTLP_ENDPOINT', { CLICKSEC_INGESTION_TOKEN: 'test-only-token' }],
  ]) {
    const result = spawnSync(
      'docker',
      ['compose', '-f', composePath, 'config', '--quiet'],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          CLICKSEC_HOST_NAME: 'linux-fixture',
          ...supplied,
        },
      },
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(missing));
  }
});

test('Linux agent bundle is pinned and reads host state without host mutation', () => {
  const composePath = 'deploy/linux-agent/docker-compose.yml';
  const configPath = 'deploy/linux-agent/config.yaml';
  assert.equal(existsSync(composePath), true, `${composePath} is missing`);
  assert.equal(existsSync(configPath), true, `${configPath} is missing`);

  const result = spawnSync(
    'docker',
    ['compose', '-f', composePath, 'config', '--format', 'json'],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        CLICKSEC_HOST_NAME: 'linux-fixture',
        CLICKSEC_INGESTION_TOKEN: 'test-only-token',
        CLICKSEC_OTLP_ENDPOINT: 'https://clicksec.example.test:4318',
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  const service = JSON.parse(result.stdout).services['clicksec-linux-agent'];
  assert.match(
    service.image,
    /^otel\/opentelemetry-collector-contrib:0\.167\.0@sha256:[a-f0-9]{64}$/,
  );
  assert.equal(service.read_only, true);
  assert.deepEqual(service.cap_drop, ['ALL']);
  assert.deepEqual(service.cap_add, ['DAC_READ_SEARCH']);
  assert.ok(service.security_opt.includes('no-new-privileges:true'));
  assert.notEqual(service.privileged, true);

  const config = readFileSync(configPath, 'utf8');
  assert.match(config, /file_log\/linux:/);
  assert.match(config, /host_metrics\/linux:/);
  assert.match(config, /resource_detection\/linux:/);
  assert.match(config, /otlp_http\/clicksec:/);
  assert.doesNotMatch(
    config,
    /\b(?:filelog|hostmetrics|resourcedetection|otlphttp)\//,
  );
  assert.match(config, /storage: file_storage/);
  assert.match(config, /authorization: \$\{env:CLICKSEC_INGESTION_TOKEN\}/);
});

test('journald is an explicit profile built from the admitted ClickSec collector graph', () => {
  const composePath = 'deploy/linux-agent/docker-compose.journald.yml';
  const dockerfilePath = 'docker/otel-collector/Dockerfile';
  const proofOverridePath = 'deploy/linux-agent/runtime-proof.compose.yml';
  const aptSourcesPath = 'deploy/linux-agent/ubuntu-snapshot.sources';
  assert.equal(existsSync(composePath), true, `${composePath} is missing`);
  assert.equal(existsSync(dockerfilePath), true, `${dockerfilePath} is missing`);
  assert.equal(
    existsSync(proofOverridePath),
    true,
    `${proofOverridePath} is missing`,
  );
  assert.equal(existsSync(aptSourcesPath), true, `${aptSourcesPath} is missing`);

  const fileCompose = readFileSync(
    'deploy/linux-agent/docker-compose.yml',
    'utf8',
  );
  const journaldCompose = readFileSync(composePath, 'utf8');
  const dockerfile = readFileSync(dockerfilePath, 'utf8');
  const proofOverride = readFileSync(proofOverridePath, 'utf8');
  const aptSources = readFileSync(aptSourcesPath, 'utf8');
  const releaseCompose = readFileSync('docker-compose.reference.yml', 'utf8');
  const releaseBundle = readFileSync(
    'scripts/deploy/release_bundle.py',
    'utf8',
  );

  assert.match(fileCompose, /\.\/config\.yaml:/);
  assert.doesNotMatch(fileCompose, /journald/i);
  assert.match(journaldCompose, /platform: linux\/amd64/);
  assert.match(
    journaldCompose,
    /image: '\$\{CLICKSEC_JOURNALD_IMAGE:\?load checked ClickSec release bundle\}'/,
  );
  assert.match(journaldCompose, /pull_policy: never/);
  assert.doesNotMatch(journaldCompose, /^\s+build:/mu);
  assert.doesNotMatch(journaldCompose, /(?:^|[/:])latest(?:$|\s)/m);
  assert.match(
    releaseCompose,
    /linux-agent-journald:[\s\S]*profiles:[\s\S]*- release[\s\S]*target: journald/u,
  );
  assert.match(
    releaseBundle,
    /'linux-agent-journald': 'CLICKSEC_JOURNALD_IMAGE'/u,
  );
  assert.match(releaseBundle, /is_canonical_digest_reference/u);
  assert.match(releaseBundle, /'loader': \{'name': loader\.name/u);
  assert.match(releaseBundle, /release loader checksum mismatch/u);

  assert.match(
    dockerfile,
    /FROM ubuntu:24\.04@sha256:496754492fb28b4d3049432f2ca787449331e23fb14f0dd3fffea86bf5a93eb4 AS journald/,
  );
  assert.match(
    dockerfile,
    /COPY --from=ocb-builder --chmod=0555 \/build\/output\/otelcol-hyperdx \/otelcol-contrib/,
  );
  assert.match(
    dockerfile,
    /COPY deploy\/linux-agent\/ubuntu-snapshot\.sources \/etc\/apt\/sources\.list\.d\/ubuntu\.sources/,
  );
  assert.match(dockerfile, /systemd=255\.4-1ubuntu8\.17/);
  assert.match(dockerfile, /rm -f \/etc\/machine-id/);
  assert.match(dockerfile, /org\.opencontainers\.image\.licenses="NOASSERTION"/);
  assert.doesNotMatch(
    dockerfile,
    /FROM otel\/opentelemetry-collector-contrib/,
  );
  assert.match(proofOverride, /context: \.\.\/\.\./);
  assert.match(proofOverride, /dockerfile: docker\/otel-collector\/Dockerfile/);
  assert.match(proofOverride, /target: journald/);
  assert.match(
    aptSources,
    /URIs: https:\/\/snapshot\.ubuntu\.com\/ubuntu\/20260911T000000Z/,
  );
  assert.match(aptSources, /Architectures: amd64/);
  assert.doesNotMatch(
    aptSources,
    /(?:archive|security)\.ubuntu\.com/,
  );
});

test('journald runtime proof refuses pulls and uses one local candidate build', () => {
  const result = spawnSync(
    'docker',
    [
      'compose',
      '-f',
      'deploy/linux-agent/docker-compose.journald.yml',
      '-f',
      'deploy/linux-agent/runtime-proof.compose.yml',
      'config',
      '--format',
      'json',
    ],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        CLICKSEC_ENVIRONMENT: 'runtime-proof',
        CLICKSEC_HOST_NAME: 'clicksec-journald-proof',
        CLICKSEC_INGESTION_TOKEN: 'test-only-token',
        CLICKSEC_JOURNALD_IMAGE: 'clicksec/linux-agent-journald:proof',
        CLICKSEC_JOURNAL_PATH: '/var/log/journal',
        CLICKSEC_JOURNAL_UNITS: 'clicksec-proof.service',
        CLICKSEC_OTLP_ENDPOINT: 'http://clicksec-journald-proof-sink:4318',
        CLICKSEC_PROOF_AGENT_IMAGE: 'clicksec/linux-agent-journald:proof',
        CLICKSEC_PROOF_JOURNAL_VOLUME: 'clicksec-proof-journal',
        CLICKSEC_PROOF_NETWORK: 'clicksec-proof-network',
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  const service = JSON.parse(result.stdout).services['clicksec-linux-agent'];
  assert.equal(service.image, 'clicksec/linux-agent-journald:proof');
  assert.equal(service.pull_policy, 'never');
  assert.equal(service.build.target, 'journald');
});

test('journald example requires explicit units without containing a real secret', () => {
  const examplePath = 'deploy/linux-agent/env.journald.example';
  assert.equal(existsSync(examplePath), true, `${examplePath} is missing`);
  const example = readFileSync(examplePath, 'utf8');

  assert.match(example, /^CLICKSEC_HOST_NAME=/m);
  assert.match(example, /^CLICKSEC_OTLP_ENDPOINT=/m);
  assert.match(example, /^CLICKSEC_INGESTION_TOKEN=replace-/m);
  assert.match(example, /^CLICKSEC_ENVIRONMENT=/m);
  assert.match(example, /checked release\.env/);
  assert.doesNotMatch(example, /^CLICKSEC_JOURNALD_IMAGE=/m);
  assert.match(example, /^CLICKSEC_JOURNAL_PATH=\/var\/log\/journal$/m);
  assert.match(example, /^CLICKSEC_JOURNAL_UNITS=ssh\.service,sshd\.service$/m);
  assert.doesNotMatch(
    example,
    /CLICKSEC_INGESTION_TOKEN=(?:team-secret|test-only-token)/,
  );
});

test('journald launcher rejects an unreplaced trust anchor before bundle code or Docker', () => {
  for (const expectedDigest of [
    'REPLACE_WITH_SHA256_FROM_AUTHENTICATED_RELEASE_RECORD',
    'A'.repeat(64),
    'a'.repeat(63),
  ]) {
    const { calls, result } = runJournaldLauncher({ expectedDigest });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /authenticated release record/u);
    assert.doesNotMatch(calls, /loader:|docker:/u);
  }
});

test('journald launcher rejects tampered SHA256SUMS before bundle code or Docker', () => {
  const { calls, result } = runJournaldLauncher({ tamperChecksums: true });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SHA256SUMS/u);
  assert.doesNotMatch(calls, /loader:|docker:/u);
});

test('journald launcher stops when the checked bundle loader fails', () => {
  const { calls, result } = runJournaldLauncher({
    loaderStatus: 42,
    releaseImage: 'registry.example.test/clicksec/journald:checked',
  });

  assert.equal(result.status, 42);
  assert.match(calls, /loader:/u);
  assert.doesNotMatch(calls, /docker:/u);
});

test('journald launcher explicitly rejects image data in the operator environment', () => {
  const { calls, result } = runJournaldLauncher({
    operatorImage: 'attacker.example/operator:latest',
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must not contain CLICKSEC_JOURNALD_IMAGE/u);
  assert.doesNotMatch(calls, /loader:|docker:/u);
});

test('journald launcher cannot start without an image in checked release.env', () => {
  const { calls, result } = runJournaldLauncher();

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /exactly one CLICKSEC_JOURNALD_IMAGE lock/u);
  assert.doesNotMatch(calls, /loader:|docker:/u);
});

test('journald launcher verifies, loads, validates, and starts the admitted image in order', () => {
  const checkedImage =
    'registry.example.test/clicksec/journald:clicksec-offline-' +
    'a'.repeat(64);
  const { calls, result } = runJournaldLauncher({
    releaseImage: checkedImage,
  });

  assert.equal(result.status, 0, result.stderr);
  const events = calls.trim().split('\n');
  assert.match(events[0], /^sha256sum:/u);
  assert.match(events[1], /^sha256sum:--strict -c SHA256SUMS$/u);
  assert.match(events[2], /^loader:/u);
  assert.match(events[3], /docker:compose --env-file \.env --env-file .*\/release\.env -f .*\/docker-compose\.journald\.yml config --quiet:inherited=unset/u);
  assert.equal(events[4], `config-image:${checkedImage}`);
  assert.match(events[5], /docker:compose .* up -d:inherited=unset/u);
  assert.equal(events[6], `up-image:${checkedImage}`);
  for (const document of [
    'deploy/linux-agent/README.md',
    'docs/clicksec/recovery-operations.md',
  ]) {
    const source = readFileSync(document, 'utf8');
    assert.match(
      source,
      /expected_release_checksums_sha256=REPLACE_WITH_SHA256_FROM_AUTHENTICATED_RELEASE_RECORD/u,
      `${document} omits the out-of-band release trust anchor`,
    );
    assert.match(
      source,
      /separately authenticated release\s+record/iu,
      `${document} does not identify the authenticated digest source`,
    );
  }
});

test('journald checked release lock wins effective Compose interpolation', () => {
  const checkedImage =
    'registry.example.test/clicksec/journald:clicksec-offline-' +
    'b'.repeat(64);
  const { result } = renderDocumentedJournaldCompose({
    operatorImage: 'attacker.example/operator:latest',
    releaseImage: checkedImage,
  });

  assert.equal(result.status, 0, result.stderr);
  const service = JSON.parse(result.stdout).services['clicksec-linux-agent'];
  assert.equal(service.image, checkedImage);
  const launcher = readFileSync(
    'deploy/linux-agent/start-journald.sh',
    'utf8',
  );
  assert.match(
    launcher,
    /env -u CLICKSEC_JOURNALD_IMAGE[\s\S]*--env-file \.env[\s\S]*--env-file "\$release_environment"/u,
  );
});

test('journald profile mounts only host inputs and retains durable state', () => {
  const composePath = 'deploy/linux-agent/docker-compose.journald.yml';
  const result = spawnSync(
    'docker',
    ['compose', '-f', composePath, 'config', '--format', 'json'],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        CLICKSEC_JOURNALD_IMAGE:
          'registry.example.test/clicksec/journald:clicksec-offline-' +
          'a'.repeat(64),
        CLICKSEC_ENVIRONMENT: 'production',
        CLICKSEC_HOST_NAME: 'linux-fixture',
        CLICKSEC_INGESTION_TOKEN: 'test-only-token',
        CLICKSEC_JOURNAL_PATH: '/var/log/journal',
        CLICKSEC_JOURNAL_UNITS: 'ssh.service,sshd.service',
        CLICKSEC_OTLP_ENDPOINT: 'https://clicksec.example.test:4318',
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  const compose = JSON.parse(result.stdout);
  const service = compose.services['clicksec-linux-agent'];
  assert.equal(
    service.image,
    'registry.example.test/clicksec/journald:clicksec-offline-' +
      'a'.repeat(64),
  );
  assert.equal(service.read_only, true);
  assert.deepEqual(service.cap_drop, ['ALL']);
  assert.deepEqual(service.cap_add, ['DAC_READ_SEARCH']);
  assert.ok(service.security_opt.includes('no-new-privileges:true'));
  assert.notEqual(service.privileged, true);
  assert.deepEqual(service.tmpfs, ['/tmp:noexec,nosuid,size=64m']);
  assert.deepEqual(service.logging, {
    driver: 'json-file',
    options: { 'max-file': '3', 'max-size': '10m' },
  });

  const volumeAt = target =>
    service.volumes.find(volume => volume.target === target);
  assert.deepEqual(volumeAt('/var/lib/otelcol'), {
    type: 'volume',
    source: 'clicksec_agent_state',
    target: '/var/lib/otelcol',
    volume: {},
  });
  assert.equal(volumeAt('/hostfs/journal')?.source, '/var/log/journal');
  assert.equal(volumeAt('/hostfs/journal')?.read_only, true);
  // The journal must already exist; Compose must not create an empty one.
  // Compose 2.40 renders the false default by omitting the key, so check
  // that it is not true, and that the source file states false explicitly.
  assert.notEqual(volumeAt('/hostfs/journal')?.bind?.create_host_path, true);
  assert.match(
    readFileSync(composePath, 'utf8'),
    /target: \/hostfs\/journal\n\s+read_only: true\n\s+bind:\n\s+create_host_path: false\n/,
  );
  assert.equal(volumeAt('/etc/machine-id')?.source, '/etc/machine-id');
  assert.equal(volumeAt('/etc/machine-id')?.read_only, true);
  assert.equal(volumeAt('/hostfs/proc')?.read_only, true);
  assert.equal(volumeAt('/hostfs/sys')?.read_only, true);
  assert.equal(volumeAt('/hostfs/var/log'), undefined);
  assert.equal(service.environment.CLICKSEC_JOURNAL_UNITS, 'ssh.service,sshd.service');
  assert.match(
    service.environment.OTEL_RESOURCE_ATTRIBUTES,
    /host\.name=linux-fixture/,
  );
  assert.match(
    service.environment.OTEL_RESOURCE_ATTRIBUTES,
    /deployment\.environment\.name=production/,
  );
});

test('journald config checkpoints cursors and export queues without file ingestion', () => {
  const configPath = 'deploy/linux-agent/journald-config.yaml';
  assert.equal(existsSync(configPath), true, `${configPath} is missing`);
  const config = readFileSync(configPath, 'utf8');

  assert.match(config, /journald\/linux:/);
  assert.match(config, /directory: \/hostfs\/journal/);
  assert.match(config, /units: \$\{env:CLICKSEC_JOURNAL_UNITS_CONFIG\}/);
  assert.match(config, /start_at: end/);
  assert.match(config, /priority: info/);
  assert.match(config, /all: true/);
  assert.match(config, /convert_message_bytes: true/);
  assert.match(config, /host_metrics\/linux:/);
  assert.match(config, /resource_detection\/linux:/);
  assert.match(config, /storage: file_storage/g);
  assert.match(config, /sending_queue:[\s\S]*storage: file_storage/);
  assert.match(config, /authorization: \$\{env:CLICKSEC_INGESTION_TOKEN\}/);
  assert.doesNotMatch(config, /file_log\/linux:/);
});

test('the Linux agent guide describes the exporter queue as at-least-once', () => {
  assert.match(
    readFileSync('deploy/linux-agent/README.md', 'utf8'),
    /at-least-once/iu,
  );
});

test('journald image retains Collector and transitive license evidence', () => {
  const dockerfile = readFileSync('docker/otel-collector/Dockerfile', 'utf8');
  const proof = readFileSync(
    'deploy/linux-agent/verify-journald-runtime.sh',
    'utf8',
  );

  for (const path of [
    '/licenses/clicksec/LICENSE',
    '/licenses/opentelemetry-collector/LICENSE',
    '/licenses/opentelemetry-collector/NOTICE',
    '/licenses/opentelemetry-collector/otel-collector-licenses.csv',
    '/licenses/go/LICENSE',
  ]) {
    assert.match(dockerfile, new RegExp(path.replaceAll('/', '\\/')));
    assert.match(
      proof,
      new RegExp(`test -s ${path.replaceAll('/', '\\/')}`),
      `runtime proof does not verify ${path}`,
    );
  }
});

test('journald profile fails Compose rendering when required settings are missing', () => {
  const composePath = 'deploy/linux-agent/docker-compose.journald.yml';
  const complete = {
    CLICKSEC_JOURNALD_IMAGE:
      'registry.example.test/clicksec/journald:clicksec-offline-' +
      'a'.repeat(64),
    CLICKSEC_ENVIRONMENT: 'production',
    CLICKSEC_HOST_NAME: 'linux-fixture',
    CLICKSEC_INGESTION_TOKEN: 'test-only-token',
    CLICKSEC_JOURNAL_UNITS: 'ssh.service,sshd.service',
    CLICKSEC_OTLP_ENDPOINT: 'https://clicksec.example.test:4318',
  };

  for (const missing of Object.keys(complete)) {
    const env = { PATH: process.env.PATH, ...complete };
    delete env[missing];
    const result = spawnSync(
      'docker',
      ['compose', '-f', composePath, 'config', '--quiet'],
      { cwd: process.cwd(), encoding: 'utf8', env },
    );

    assert.notEqual(result.status, 0, `${missing} was optional`);
    assert.match(result.stderr, new RegExp(missing));
  }
});

test('journald entrypoint validates bounded units and settings without leaking tokens', () => {
  const entrypointPath = 'deploy/linux-agent/journald-entrypoint.sh';
  assert.equal(
    existsSync(entrypointPath),
    true,
    `${entrypointPath} is missing`,
  );
  const complete = {
    PATH: process.env.PATH,
    CLICKSEC_ENVIRONMENT: 'production',
    CLICKSEC_HOST_NAME: 'linux-fixture',
    CLICKSEC_INGESTION_TOKEN: 'never-print-this-test-token',
    CLICKSEC_JOURNAL_PATH: '/var/log/journal',
    CLICKSEC_JOURNAL_UNITS: 'ssh.service,sshd.service',
    CLICKSEC_OTLP_ENDPOINT: 'https://clicksec.example.test:4318',
  };
  const validate = overrides =>
    spawnSync('sh', [entrypointPath, '--validate-env-only'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...complete, ...overrides },
    });

  const valid = validate({});
  assert.equal(valid.status, 0, valid.stderr);
  assert.doesNotMatch(valid.stdout + valid.stderr, /never-print-this-test-token/);

  const entrypoint = readFileSync(entrypointPath, 'utf8');
  assert.doesNotMatch(
    entrypoint,
    /\beval\b/u,
    'the fixed required-setting boundary must not execute dynamic shell code',
  );

  for (const [field, overrides] of [
    ['CLICKSEC_HOST_NAME', { CLICKSEC_HOST_NAME: 'host,name' }],
    ['CLICKSEC_ENVIRONMENT', { CLICKSEC_ENVIRONMENT: 'prod,owner=other' }],
    [
      'CLICKSEC_OTLP_ENDPOINT',
      { CLICKSEC_OTLP_ENDPOINT: 'https://clicksec.example.test:4318/path' },
    ],
    [
      'CLICKSEC_OTLP_ENDPOINT',
      { CLICKSEC_OTLP_ENDPOINT: 'https://clicksec.example.test:99999' },
    ],
    ['CLICKSEC_JOURNAL_PATH', { CLICKSEC_JOURNAL_PATH: '/etc' }],
    ['CLICKSEC_JOURNAL_UNITS', { CLICKSEC_JOURNAL_UNITS: 'ssh.service,*' }],
    [
      'CLICKSEC_JOURNAL_UNITS',
      { CLICKSEC_JOURNAL_UNITS: `${'a'.repeat(129)}.service` },
    ],
    [
      'CLICKSEC_JOURNAL_UNITS',
      { CLICKSEC_JOURNAL_UNITS: 'ssh.service,ssh.service' },
    ],
    [
      'CLICKSEC_JOURNAL_UNITS',
      {
        CLICKSEC_JOURNAL_UNITS:
          'a.service,b.service,c.service,d.service,e.service,f.service,g.service,h.service,i.service',
      },
    ],
  ]) {
    const result = validate(overrides);
    assert.notEqual(result.status, 0, `${field} accepted ${overrides[field]}`);
    assert.match(result.stderr, new RegExp(field));
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /never-print-this-test-token/,
    );
  }

  const dockerfile = readFileSync('docker/otel-collector/Dockerfile', 'utf8');
  assert.match(
    dockerfile,
    /COPY --chmod=0555 deploy\/linux-agent\/journald-entrypoint\.sh \/usr\/local\/bin\/journald-entrypoint/,
  );
  assert.match(
    dockerfile,
    /ENTRYPOINT \["\/usr\/local\/bin\/journald-entrypoint"\]/,
  );
});

test('journald runtime proof is isolated and cleans only named disposable resources', () => {
  const scriptPath = 'deploy/linux-agent/verify-journald-runtime.sh';
  const fixturePath = 'deploy/linux-agent/Dockerfile.journald-fixture';
  const overridePath = 'deploy/linux-agent/runtime-proof.compose.yml';
  const sinkPath = 'deploy/linux-agent/runtime-proof-sink.yaml';
  const agentProofConfigPath =
    'deploy/linux-agent/runtime-proof-agent.yaml';
  for (const path of [
    scriptPath,
    fixturePath,
    overridePath,
    sinkPath,
    agentProofConfigPath,
  ]) {
    assert.equal(existsSync(path), true, `${path} is missing`);
  }

  const script = readFileSync(scriptPath, 'utf8');
  assert.match(script, /clicksec-journald-proof-/);
  assert.match(script, /docker compose[\s\S]*down --volumes --remove-orphans/);
  assert.match(script, /trap cleanup/);
  assert.match(script, /CLICKSEC_PROOF_JOURNAL_VOLUME/);
  assert.match(script, /runtime proof agent diagnostics/);
  assert.match(script, /runtime proof sink diagnostics/);
  assert.match(script, /--force-recreate/);
  assert.match(script, /queued_marker_count=1/);
  assert.match(script, /restart_marker_count=1/);
  assert.match(script, /wait_for_agent_consumption/);
  assert.match(
    script,
    /write_fixture_record "\$queued_marker"[\s\S]*wait_for_agent_consumption "\$queued_marker"[\s\S]*compose up -d --force-recreate clicksec-linux-agent/u,
  );
  assert.doesNotMatch(
    script,
    /write_fixture_record "\$queued_marker"\s+sleep 8/u,
  );
  assert.doesNotMatch(script, /docker (?:system|volume|container) prune/);
  assert.doesNotMatch(script, /\b(?:logger|systemd-run)\b/);
  assert.doesNotMatch(script, /(?:(?:CT|VM) \d+|clicksec-reference)/);

  const sink = readFileSync(sinkPath, 'utf8');
  assert.match(sink, /otlp\/proof:/);
  assert.match(sink, /debug\/proof:/);
  assert.match(sink, /verbosity: detailed/);
  const override = readFileSync(overridePath, 'utf8');
  assert.match(override, /external: true/);
  assert.match(override, /CLICKSEC_PROOF_NETWORK/);
  assert.match(override, /CLICKSEC_PROOF_JOURNAL_VOLUME/);
  assert.match(override, /target: journald/);
  assert.match(override, /CLICKSEC_RELEASE_REVISION: runtime-proof-final/);
  assert.match(override, /CLICKSEC_RELEASE_VERSION: runtime-proof-final/);
  assert.match(override, /CLICKSEC_PROOF_AGENT_IMAGE/);
  assert.match(override, /runtime-proof-agent\.yaml/);
  const agentProofConfig = readFileSync(agentProofConfigPath, 'utf8');
  assert.match(agentProofConfig, /debug\/proof:/);
  assert.match(agentProofConfig, /verbosity: detailed/);
  assert.match(
    agentProofConfig,
    /exporters: \[debug\/proof, otlp_http\/clicksec\]/,
  );
  assert.match(
    script,
    /proof_agent_image='clicksec\/linux-agent-journald:collector0\.167\.0-systemd255\.4-1ubuntu8\.17-r2'/,
  );
  assert.match(script, /CLICKSEC_JOURNALD_IMAGE=/);
  assert.match(script, /CLICKSEC_PROOF_USE_EXISTING_IMAGE/);
  assert.match(script, /docker image inspect "\$proof_agent_image"/);
  assert.match(script, /candidate_image_id=.*inspect_candidate_image/);
  assert.match(script, /final_candidate_image_id=.*inspect_candidate_image/);
  assert.match(script, /candidate_image_id=%s\\n/);
  assert.match(script, /"\$final_candidate_image_id" != "\$candidate_image_id"/);
  assert.match(script, /--entrypoint \/otelcol-contrib/);
  assert.doesNotMatch(
    script,
    /otel\/opentelemetry-collector-contrib/,
    'the proof sink must reuse the patched Collector image',
  );

  const fixture = readFileSync(fixturePath, 'utf8');
  assert.doesNotMatch(fixture, /otel\/opentelemetry-collector-contrib/);
  assert.match(
    fixture,
    /FROM golang:1\.26-alpine@sha256:6e5de3f5b9fb7e30b8bb2ffe8dcbcbdaa2990f0f31267456eabe83f870a623be AS certs/,
  );
  assert.match(fixture, /COPY --from=certs \/etc\/ssl\/certs/);
  assert.match(fixture, /COPY ubuntu-snapshot\.sources/);
  assert.match(fixture, /systemd-journal-remote/);
  assert.match(fixture, /systemd-journal-remote=255\.4-1ubuntu8\.17/);
});

test('journald runtime proof rejects candidate image drift', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'clicksec-journald-drift-'));
  const docker = path.join(temp, 'docker');
  const sleep = path.join(temp, 'sleep');
  const calls = path.join(temp, 'docker-calls');
  const records = path.join(temp, 'journal-records');
  const inspectCount = path.join(temp, 'inspect-count');
  writeFileSync(
    docker,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$CLICKSEC_TEST_DOCKER_LOG"
if [ "$1 $2" = 'image inspect' ]; then
  count=0
  [ ! -f "$CLICKSEC_TEST_INSPECT_COUNT" ] || count=$(cat "$CLICKSEC_TEST_INSPECT_COUNT")
  count=$((count + 1))
  printf '%s\\n' "$count" > "$CLICKSEC_TEST_INSPECT_COUNT"
  if [ "$count" -eq 1 ]; then
    printf '%s\\n' 'sha256:89e08bd8cdc3ee0a7e40ef1c4ffef777606724e6c00931ba7f05957b32437cfc'
  else
    printf '%s\\n' 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  fi
  exit 0
fi
if [ "$1" = compose ]; then
  case "$*" in
    *' logs '*)
      printf '%s\\n' 'Everything is ready'
      [ ! -f "$CLICKSEC_TEST_RECORDS" ] || cat "$CLICKSEC_TEST_RECORDS"
      ;;
  esac
  exit 0
fi
if [ "$1" = logs ]; then
  printf '%s\\n' 'Everything is ready'
  [ ! -f "$CLICKSEC_TEST_RECORDS" ] || cat "$CLICKSEC_TEST_RECORDS"
  exit 0
fi
if [ "$1" = run ]; then
  case "$*" in
    *'--interactive'*) sed -n 's/^MESSAGE=//p' >> "$CLICKSEC_TEST_RECORDS" ;;
    *'--entrypoint /usr/bin/journalctl'*)
      [ ! -f "$CLICKSEC_TEST_RECORDS" ] || cat "$CLICKSEC_TEST_RECORDS"
      ;;
  esac
  exit 0
fi
exit 0
`,
  );
  writeFileSync(sleep, '#!/bin/sh\nexit 0\n');
  chmodSync(docker, 0o755);
  chmodSync(sleep, 0o755);

  try {
    const result = spawnSync(
      'sh',
      ['deploy/linux-agent/verify-journald-runtime.sh'],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${temp}:${process.env.PATH}`,
          CLICKSEC_PROOF_USE_EXISTING_IMAGE: '1',
          CLICKSEC_TEST_DOCKER_LOG: calls,
          CLICKSEC_TEST_INSPECT_COUNT: inspectCount,
          CLICKSEC_TEST_RECORDS: records,
        },
        timeout: 10_000,
      },
    );
    assert.notEqual(result.status, 0, 'candidate image drift must fail proof');
    assert.match(result.stderr, /candidate image ID changed/u);
    assert.equal(
      result.stdout.match(/^candidate_image_id=sha256:[a-f0-9]{64}$/gmu)
        ?.length,
      1,
    );
    assert.equal(readFileSync(inspectCount, 'utf8').trim(), '2');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('journald runtime proof exits after signal cleanup', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'clicksec-journald-signal-'));
  const docker = path.join(temp, 'docker');
  const calls = path.join(temp, 'docker-calls');
  const sent = path.join(temp, 'signal-sent');
  writeFileSync(
    docker,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$CLICKSEC_TEST_DOCKER_LOG"
case "$*" in
  *'build --pull'*)
    if [ ! -e "$CLICKSEC_TEST_SIGNAL_SENT" ]; then
      : > "$CLICKSEC_TEST_SIGNAL_SENT"
      kill -TERM "$PPID"
    fi
    ;;
esac
exit 0
`,
  );
  chmodSync(docker, 0o755);

  try {
    const result = spawnSync(
      'sh',
      ['deploy/linux-agent/verify-journald-runtime.sh'],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${temp}:${process.env.PATH}`,
          CLICKSEC_TEST_DOCKER_LOG: calls,
          CLICKSEC_TEST_SIGNAL_SENT: sent,
        },
        timeout: 10_000,
      },
    );
    assert.notEqual(result.status, 0, 'TERM must produce a nonzero exit');
    const invocations = readFileSync(calls, 'utf8');
    assert.equal(
      invocations.match(/down --volumes --remove-orphans/gu)?.length,
      1,
      'signal cleanup must run exactly once',
    );
    assert.doesNotMatch(
      invocations,
      /--entrypoint \/bin\/sh/u,
      'proof continued after its signal cleanup',
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
