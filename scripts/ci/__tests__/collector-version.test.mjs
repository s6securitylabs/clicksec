import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Every place that names the Collector or its supervisor must name the same
// release. The ARG defaults in the Dockerfiles set the version; the digests and
// commit are listed here. When you update the Collector, change the Dockerfiles
// and this table first, then follow the failures.
//
// .env is left out on purpose. It still has two old OTEL_COLLECTOR_* lines, but
// nothing reads them, and the commit check does not allow changes to that file.
const RELEASE = {
  // Stable contrib modules carry their own number for the same release.
  stableContrib: '1.6.0',
  contribCommit: '12e6ffebc669eb1ff62351328dc39b0fd1816791',
  contribArchive:
    'a08271cbbcef26a40ffce14ca52fcfa382260bb12e1d1086ba73b0e049ded8d6',
  builderImage:
    '6c812601cdfc9abf8822da4636ed63f0b6b447d5d404ff889e865b86c2c0f691',
  contribImage:
    'cdae41ea60d3fda9039c190dfa63a520258087b16cfaef4aae5e4777ba739a5f',
};

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = file => readFileSync(path.join(root, file), 'utf8');
const tracked = (...patterns) =>
  execFileSync('git', ['ls-files', '--', ...patterns], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);

const image = read('docker/otel-collector/Dockerfile');
const collector = image.match(
  /^ARG OTEL_COLLECTOR_VERSION=(\d+\.\d+\.\d+)$/mu,
)?.[1];
const core = image.match(
  /^ARG OTEL_COLLECTOR_CORE_VERSION=(\d+\.\d+\.\d+)$/mu,
)?.[1];

// Text that is allowed to name an older release, with the reason.
const OLDER_RELEASES_ALLOWED = new Map([
  ['CHANGELOG.md', 'history'],
  ['packages/otel-collector/CHANGELOG.md', 'history'],
  ['docs/clicksec/journald-runtime-evidence.json', 'record of a real run'],
  ['packages/otel-collector/queue-patch/install/main_test.go', 'refusal test'],
  [
    'packages/otel-collector/standard-exporter-patch/install_test.go',
    'refusal test',
  ],
  [
    'packages/otel-collector/standard-exporter-patch/install.go',
    'explains why the queue default of that release is kept',
  ],
  [
    'packages/otel-collector/fluentforward-patch/install.go',
    'explains why that release had no connection limit',
  ],
  [
    'packages/otel-collector/fluentforward-patch/install_test.go',
    'refusal test',
  ],
  [
    'packages/otel-collector/supervisor-patch/connection_recovery.go.txt',
    'explains the stored layout',
  ],
  [
    'packages/otel-collector/supervisor-patch/connection_recovery_test.go.txt',
    'explains the stored layout',
  ],
  ['docker/otel-collector/edge.config.yaml', 'dated observation'],
  ['scripts/ci/__tests__/pinned-versions.test.mjs', 'sample of an old pin'],
  ['smoke-tests/reference-deployment/fleet-upgrade.bats', 'upgrade start'],
  [
    'packages/api/src/routers/api/__tests__/agents.int.test.ts',
    'fleet with mixed versions',
  ],
  ['packages/api/src/__tests__/fleetRollout.int.test.ts', 'upgrade start'],
  ['packages/api/src/fleet/__tests__/rolloutService.test.ts', 'upgrade start'],
  [
    'packages/api/src/fleet/__tests__/upgradeProjection.test.ts',
    'upgrade start',
  ],
  [
    'packages/api/src/opamp/utils/__tests__/agentTelemetry.test.ts',
    'sample agent',
  ],
  [
    'packages/api/src/pipelines/__tests__/previewVersion.test.ts',
    'refusal test',
  ],
  ['scripts/clicksec/packaged-analyst-journey-proof.mjs', 'upgrade start'],
  ['scripts/clicksec/packaged-installation-proof.mjs', 'upgrade start'],
]);

test('every image file sets the same exact Collector versions', () => {
  assert.ok(
    collector,
    'the Dockerfile must set OTEL_COLLECTOR_VERSION to X.Y.Z',
  );
  assert.ok(
    core,
    'the Dockerfile must set OTEL_COLLECTOR_CORE_VERSION to X.Y.Z',
  );
  let found = 0;
  for (const file of tracked('*Dockerfile*')) {
    for (const [, name, version] of read(file).matchAll(
      /^ARG (OTEL_COLLECTOR_(?:CORE_)?VERSION)=(.*)$/gmu,
    )) {
      found += 1;
      assert.equal(
        version,
        name === 'OTEL_COLLECTOR_VERSION' ? collector : core,
        `${file} sets ${name}`,
      );
    }
  }
  assert.equal(found, 6, 'three image files each set both versions');
});

test('every Go stage of these images uses the pinned Go releases', () => {
  // docker/mongo has its own Go stage and is updated separately.
  const pinned = new Set([
    '1.26.12-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe',
    '1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa',
  ]);
  let found = 0;
  for (const file of [
    'docker/otel-collector/Dockerfile',
    'docker/hyperdx/Dockerfile',
    'packages/api/Dockerfile',
  ])
    for (const [, reference] of read(file).matchAll(
      /^FROM (?:--platform=\S+ )?golang:(\S+)/gmu,
    )) {
      found += 1;
      assert.ok(pinned.has(reference), `${file} uses golang:${reference}`);
    }
  assert.equal(found, 12);
});

test('nothing outside the image files sets the Collector versions', () => {
  // A build argument would override the Dockerfile, but the builder image
  // digest there only fits one version.
  for (const file of tracked(
    '*.yml',
    '*.yaml',
    '*.sh',
    'Makefile',
    '*package.json',
    '*project.json',
    ':!packages/otel-collector/builder-config.yaml',
    ':!.planning/*',
  ))
    assert.doesNotMatch(
      read(file),
      /OTEL_COLLECTOR_(?:CORE_)?VERSION/u,
      `${file} must leave the Collector version to the Dockerfile`,
    );
});

test('every Collector image and source archive is the pinned one', () => {
  // docker/hostmetrics is an unused upstream development image. No compose file
  // or script builds it, and its settings only suit the old version it names.
  const files = tracked(
    '*Dockerfile*',
    '*.yml',
    '*.yaml',
    '*.sh',
    '*.py',
    ':!docker/hostmetrics/*',
  );
  const counts = { builder: 0, contrib: 0, archive: 0 };
  for (const file of files) {
    const text = read(file);
    for (const [, kind, tag, digest] of text.matchAll(
      /otel\/opentelemetry-collector-(builder|contrib):([\w.${}-]+)(?:@sha256:([0-9a-f]+))?/gu,
    )) {
      counts[kind] += 1;
      assert.ok(
        [collector, '${OTEL_COLLECTOR_VERSION}'].includes(tag),
        `${file} uses ${kind} image ${tag}`,
      );
      // The Python helper lets the caller choose the image and has no digest.
      if (!file.endsWith('.py'))
        assert.equal(digest, RELEASE[`${kind}Image`], `${file} ${kind} digest`);
    }
    for (const [, checksum, commit] of text.matchAll(
      /--checksum=sha256:([0-9a-f]+) \S+opentelemetry-collector-contrib\/archive\/([0-9a-f]+)/gu,
    )) {
      counts.archive += 1;
      assert.equal(checksum, RELEASE.contribArchive, `${file} archive hash`);
      assert.equal(commit, RELEASE.contribCommit, `${file} archive commit`);
    }
  }
  assert.ok(counts.builder >= 3 && counts.contrib >= 2 && counts.archive >= 2);
});

test('the image files pin the same dependency lists', () => {
  const pins = { collector: new Set(), supervisor: new Set() };
  for (const file of tracked('*Dockerfile*')) {
    for (const [, profile, mod, sum] of read(file).matchAll(
      /run-go\.sh (collector|supervisor) \\\s+([0-9a-f]{64}) \\\s+([0-9a-f]{64})/gu,
    ))
      pins[profile].add(`${mod} ${sum}`);
  }
  assert.equal(pins.collector.size, 1, [...pins.collector].join('\n'));
  assert.equal(pins.supervisor.size, 1, [...pins.supervisor].join('\n'));
  const loader = read(
    'packages/otel-collector/cmd/supervisor-config/main_test.go',
  );
  for (const hash of [...pins.supervisor][0].split(' '))
    assert.ok(loader.includes(hash), `supervisor-config test lacks ${hash}`);
});

test('the builder list uses one release for every upstream component', () => {
  const list = read('packages/otel-collector/builder-config.yaml');
  const entries = [...list.matchAll(/^\s+(\S+\/\S+)\n\s+v(\S+)$/gmu)];
  assert.ok(entries.length >= 55);
  const stable = [];
  for (const [, module, version] of entries) {
    if (module.startsWith('github.com/hyperdxio/')) continue;
    if (/^\d/u.test(version)) {
      assert.match(module, /opentelemetry-collector-contrib\//u);
      assert.equal(version, RELEASE.stableContrib, module);
      stable.push(module);
    } else
      assert.match(
        version,
        /^__OTEL_COLLECTOR_(?:CORE_)?VERSION__$/u,
        `${module} must follow the Dockerfile`,
      );
  }
  assert.ok(stable.length > 0);
});

test('our Go modules are built against the same release', () => {
  let found = 0;
  for (const file of tracked('*go.mod')) {
    for (const [, module, version] of read(file).matchAll(
      /^\s*(?:require )?((?:go\.opentelemetry\.io\/collector|github\.com\/open-telemetry\/opentelemetry-collector-contrib)\/\S+) v(\S+)/gmu,
    )) {
      found += 1;
      assert.ok(
        [collector, core].includes(version),
        `${file} uses ${module} v${version}`,
      );
    }
  }
  assert.ok(found >= 40, `only ${found} Collector modules were found`);
});

test('source patches and preview name the same release', () => {
  for (const [file, text] of [
    ['packages/otel-collector/queue-patch/install/main.go', `"v${collector}"`],
    [
      'packages/otel-collector/standard-exporter-patch/install.go',
      `clickhouseexporter@v${collector}`,
    ],
    [
      'packages/otel-collector/fluentforward-patch/install.go',
      `fluentforwardreceiver@v${collector}`,
    ],
    [
      'packages/api/src/pipelines/previewDiagnostics.ts',
      `PREVIEW_COLLECTOR_VERSION = 'v${collector}'`,
    ],
    [
      'packages/app/src/pipelines/types.ts',
      `collectorVersion: 'v${collector}'`,
    ],
    [
      'packages/otel-collector/standard-build-patch/install-supervisor-tests.go',
      RELEASE.contribCommit.slice(0, 8),
    ],
    [
      'smoke-tests/reference-deployment/lake-admission/manifest.json',
      `git:${RELEASE.contribCommit}`,
    ],
  ])
    assert.ok(read(file).includes(text), `${file} must contain ${text}`);
});

test('both shipped Collector images put the old defaults back', () => {
  // An agent can start with a configuration from an older app in either image.
  // The preview runner only reads configurations from its own app.
  for (const file of [
    'docker/otel-collector/Dockerfile',
    'docker/hyperdx/Dockerfile',
  ]) {
    const text = read(file);
    const build = text.lastIndexOf('ocb --config=builder-config.yaml --skip-g');
    for (const step of [
      'go run /build/standard-exporter-patch/install.go',
      'go run /build/fluentforward-patch/install.go',
      '-replace=github.com/open-telemetry/opentelemetry-collector-contrib/receiver/fluentforwardreceiver=/build/fluentforwardreceiver',
    ]) {
      const at = text.indexOf(step);
      assert.ok(at > 0 && at < build, `${file} must run ${step}`);
    }
  }
});

test('no file still names an older Collector release', () => {
  // Any "Collector 0.N.0"-shaped version other than the current one. Documents
  // under docs/ record past runs and are checked only where they give pins.
  const files = tracked(
    '*.ts',
    '*.tsx',
    '*.mjs',
    '*.go',
    '*.txt',
    '*.sh',
    '*.bats',
    '*.yaml',
    '*.yml',
    '*.json',
    '*.py',
    '*Dockerfile*',
    'deploy/*.md',
    'packages/otel-collector/*.md',
  ).filter(
    file =>
      !file.startsWith('.planning/') &&
      !file.startsWith('docs/') &&
      !OLDER_RELEASES_ALLOWED.has(file) &&
      file !== 'scripts/ci/__tests__/collector-version.test.mjs',
  );
  const wrong = [];
  for (const file of files)
    for (const [text] of read(file).matchAll(
      /(?:[cC]ollector(?:-hyperdx|Version)?|expectedServiceVersion|service\.version|agentVersions)[^\n]{0,60}?\bv?0\.1[4-9]\d\.\d+/gu,
    ))
      if (!text.endsWith(collector)) wrong.push(`${file}: ${text}`);
  assert.deepEqual(wrong, []);
});
